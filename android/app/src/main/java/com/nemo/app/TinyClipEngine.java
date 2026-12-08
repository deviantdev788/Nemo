package com.nemo.app;

import android.content.res.AssetManager;
import android.content.ContentResolver;
import android.net.Uri;
import android.util.Log;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import org.tensorflow.lite.Interpreter;
import org.tensorflow.lite.Tensor;

import java.io.FileInputStream;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.MappedByteBuffer;
import java.nio.channels.FileChannel;
import java.util.Arrays;
import java.util.HashMap;
import java.util.Map;

final class TinyClipEngine {
    private static final String TAG = "TinyClipEngine";
    private static final String IMAGE_MODEL_ASSET = "models/image_encoder_int8.tflite";
    private static final String TEXT_MODEL_ASSET = "models/text_encoder_int8.tflite";

    private final AssetManager assets;
    private final ModelState imageModel = new ModelState("image_encoder", IMAGE_MODEL_ASSET);
    private final ModelState textModel = new ModelState("text_encoder", TEXT_MODEL_ASSET);
    private TinyClipTokenizerDiagnostics.TokenizerSession textTokenizer;
    private ByteBuffer imageInputBuffer;

    TinyClipEngine(AssetManager assets) {
        this.assets = assets;
    }

    synchronized JSObject getModelInfo() {
        loadIfNeeded(imageModel);
        loadIfNeeded(textModel);

        JSObject result = new JSObject();
        result.put("imageEncoder", describe(imageModel));
        result.put("textEncoder", describe(textModel));
        return result;
    }

    synchronized TextEncodingResult encodeText(String query) throws TextEncodingException {
        int[][] tokens;
        try {
            if (textTokenizer == null) {
                textTokenizer = TinyClipTokenizerDiagnostics.openTokenizer(assets);
            }
            tokens = textTokenizer.encode(query);
        } catch (Exception | UnsatisfiedLinkError error) {
            throw new TextEncodingException(
                TextEncodingException.Stage.TOKENIZATION,
                "Could not tokenize text query: " + error.getMessage(),
                error
            );
        }

        try {
            loadIfNeeded(textModel);
            if (textModel.interpreter == null) {
                throw new IllegalStateException(
                    "Text encoder failed to load: " + textModel.error);
            }
            validateTextModelSignature(textModel.interpreter);

            int[][] inputIds = {tokens[0]};
            int[][] attentionMask = {tokens[1]};
            float[][] rawOutput = new float[1][512];
            Map<Integer, Object> outputs = new HashMap<>();
            outputs.put(0, rawOutput);
            textModel.interpreter.runForMultipleInputsOutputs(
                new Object[] {inputIds, attentionMask},
                outputs
            );

            NormalizedEmbedding normalized = normalizeEmbedding(rawOutput[0]);
            return new TextEncodingResult(
                normalized.values,
                normalized.rawNorm,
                normalized.normalizedNorm,
                textTokenizer.tokenizerHash()
            );
        } catch (RuntimeException | UnsatisfiedLinkError error) {
            throw new TextEncodingException(
                TextEncodingException.Stage.INFERENCE,
                "Text encoder inference failed: " + error.getMessage(),
                error
            );
        }
    }

    synchronized ImageEncodingResult encodeImage(
        ContentResolver resolver,
        Uri uri
    ) throws ImageEncodingException {
        try {
            if (imageInputBuffer == null) {
                imageInputBuffer = ByteBuffer
                    .allocateDirect(TinyClipImagePreprocessor.INPUT_BYTES)
                    .order(ByteOrder.nativeOrder());
            }
            TinyClipImagePreprocessor.preprocess(resolver, uri, imageInputBuffer);
        } catch (IOException | RuntimeException error) {
            throw new ImageEncodingException(
                ImageEncodingException.Stage.PREPROCESSING,
                "Could not preprocess gallery image: " + error.getMessage(),
                error
            );
        } catch (OutOfMemoryError error) {
            throw new ImageEncodingException(
                ImageEncodingException.Stage.PREPROCESSING,
                "Not enough memory to preprocess this image.",
                error
            );
        }

        try {
            loadIfNeeded(imageModel);
            if (imageModel.interpreter == null) {
                throw new IllegalStateException(
                    "Image encoder failed to load: " + imageModel.error);
            }
            validateImageModelSignature(imageModel.interpreter);

            imageInputBuffer.position(0);
            imageInputBuffer.limit(TinyClipImagePreprocessor.INPUT_BYTES);
            float[][] rawOutput = new float[1][512];
            imageModel.interpreter.run(imageInputBuffer, rawOutput);

            NormalizedEmbedding normalized = normalizeEmbedding(rawOutput[0]);
            return new ImageEncodingResult(
                normalized.values,
                normalized.rawNorm,
                normalized.normalizedNorm
            );
        } catch (RuntimeException | UnsatisfiedLinkError error) {
            throw new ImageEncodingException(
                ImageEncodingException.Stage.INFERENCE,
                "Image encoder inference failed: " + error.getMessage(),
                error
            );
        } catch (OutOfMemoryError error) {
            throw new ImageEncodingException(
                ImageEncodingException.Stage.INFERENCE,
                "Not enough memory to run image inference.",
                error
            );
        }
    }

    synchronized void close() {
        closeModel(imageModel);
        closeModel(textModel);
        imageInputBuffer = null;
        if (textTokenizer != null) {
            try {
                textTokenizer.close();
            } catch (Exception error) {
                Log.e(TAG, "Could not close TinyCLIP tokenizer", error);
            } finally {
                textTokenizer = null;
            }
        }
    }

    static NormalizedEmbedding normalizeEmbedding(float[] raw) {
        if (raw == null || raw.length != 512) {
            throw new IllegalArgumentException(
                "Expected a 512-dimensional embedding.");
        }

        double squaredNorm = 0;
        for (float value : raw) {
            if (!Float.isFinite(value)) {
                throw new IllegalStateException(
                    "Embedding contains a non-finite value.");
            }
            squaredNorm += (double) value * value;
        }

        double rawNorm = Math.sqrt(squaredNorm);
        if (!Double.isFinite(rawNorm) || rawNorm <= 0) {
            throw new IllegalStateException(
                "Embedding norm is zero or non-finite.");
        }

        float[] normalized = new float[raw.length];
        double normalizedSquaredNorm = 0;
        for (int i = 0; i < raw.length; i++) {
            normalized[i] = (float) (raw[i] / rawNorm);
            if (!Float.isFinite(normalized[i])) {
                throw new IllegalStateException(
                    "Normalized embedding contains a non-finite value.");
            }
            normalizedSquaredNorm += (double) normalized[i] * normalized[i];
        }

        double normalizedNorm = Math.sqrt(normalizedSquaredNorm);
        if (!Double.isFinite(normalizedNorm)
            || Math.abs(normalizedNorm - 1.0) > 1e-5) {
            throw new IllegalStateException(
                "Normalized embedding has an invalid L2 norm: " + normalizedNorm);
        }

        return new NormalizedEmbedding(normalized, rawNorm, normalizedNorm);
    }

    private static void validateTextModelSignature(Interpreter interpreter) {
        if (interpreter.getInputTensorCount() != 2
            || interpreter.getOutputTensorCount() != 1) {
            throw new IllegalStateException(
                "Text encoder must have two inputs and one output.");
        }

        Tensor inputIds = interpreter.getInputTensor(0);
        Tensor attentionMask = interpreter.getInputTensor(1);
        Tensor output = interpreter.getOutputTensor(0);
        if (inputIds.dataType() != org.tensorflow.lite.DataType.INT32
            || attentionMask.dataType() != org.tensorflow.lite.DataType.INT32
            || output.dataType() != org.tensorflow.lite.DataType.FLOAT32
            || !Arrays.equals(inputIds.shape(), new int[] {1, 77})
            || !Arrays.equals(attentionMask.shape(), new int[] {1, 77})
            || !Arrays.equals(output.shape(), new int[] {1, 512})) {
            throw new IllegalStateException(
                "Text encoder tensor signature differs from the supported [1,77] INT32 "
                    + "inputs and [1,512] FLOAT32 output.");
        }
    }

    private static void validateImageModelSignature(Interpreter interpreter) {
        if (interpreter.getInputTensorCount() != 1
            || interpreter.getOutputTensorCount() != 1) {
            throw new IllegalStateException(
                "Image encoder must have one input and one output.");
        }

        Tensor input = interpreter.getInputTensor(0);
        Tensor output = interpreter.getOutputTensor(0);
        if (input.dataType() != org.tensorflow.lite.DataType.FLOAT32
            || output.dataType() != org.tensorflow.lite.DataType.FLOAT32
            || !Arrays.equals(input.shape(), new int[] {1, 3, 224, 224})
            || !Arrays.equals(output.shape(), new int[] {1, 512})) {
            throw new IllegalStateException(
                "Image encoder tensor signature differs from the supported "
                    + "[1,3,224,224] FLOAT32 input and [1,512] FLOAT32 output.");
        }
    }

    private void loadIfNeeded(ModelState model) {
        if (model.attempted) {
            return;
        }
        model.attempted = true;

        try (android.content.res.AssetFileDescriptor descriptor = assets.openFd(model.assetPath);
             FileInputStream stream = new FileInputStream(descriptor.getFileDescriptor())) {
            FileChannel channel = stream.getChannel();
            model.modelBuffer = channel.map(
                FileChannel.MapMode.READ_ONLY,
                descriptor.getStartOffset(),
                descriptor.getLength()
            );
            model.interpreter = new Interpreter(
                model.modelBuffer,
                new Interpreter.Options().setNumThreads(1)
            );
            model.error = null;
        } catch (IOException | RuntimeException error) {
            model.error = error.getClass().getSimpleName() + ": " + error.getMessage();
            Log.e(TAG, "Could not load " + model.assetPath, error);
            model.modelBuffer = null;
            if (model.interpreter != null) {
                model.interpreter.close();
                model.interpreter = null;
            }
        }
    }

    private JSObject describe(ModelState model) {
        JSObject result = new JSObject();
        result.put("loaded", model.interpreter != null);

        if (model.interpreter == null) {
            result.put("inputTensorCount", 0);
            result.put("outputTensorCount", 0);
            result.put("inputs", new JSArray());
            result.put("outputs", new JSArray());
            result.put("error", model.error == null ? "Model is not loaded." : model.error);
            return result;
        }

        result.put("inputTensorCount", model.interpreter.getInputTensorCount());
        result.put("outputTensorCount", model.interpreter.getOutputTensorCount());
        result.put("inputs", describeTensors(model.interpreter, true));
        result.put("outputs", describeTensors(model.interpreter, false));
        return result;
    }

    private JSArray describeTensors(Interpreter interpreter, boolean inputs) {
        JSArray tensors = new JSArray();
        int count = inputs ? interpreter.getInputTensorCount() : interpreter.getOutputTensorCount();

        for (int i = 0; i < count; i++) {
            Tensor tensor = inputs ? interpreter.getInputTensor(i) : interpreter.getOutputTensor(i);
            JSObject info = new JSObject();
            info.put("name", tensor.name());
            info.put("shape", toJsArray(tensor.shape()));
            info.put("dataType", tensor.dataType().toString());
            tensors.put(info);
        }
        return tensors;
    }

    private JSArray toJsArray(int[] values) {
        JSArray result = new JSArray();
        for (int value : values) {
            result.put(value);
        }
        return result;
    }

    private void closeModel(ModelState model) {
        if (model.interpreter != null) {
            model.interpreter.close();
            model.interpreter = null;
        }
        model.modelBuffer = null;
    }

    private static final class ModelState {
        final String name;
        final String assetPath;
        Interpreter interpreter;
        MappedByteBuffer modelBuffer;
        String error;
        boolean attempted;

        ModelState(String name, String assetPath) {
            this.name = name;
            this.assetPath = assetPath;
        }
    }

    static final class NormalizedEmbedding {
        final float[] values;
        final double rawNorm;
        final double normalizedNorm;

        NormalizedEmbedding(float[] values, double rawNorm, double normalizedNorm) {
            this.values = values;
            this.rawNorm = rawNorm;
            this.normalizedNorm = normalizedNorm;
        }
    }

    static final class TextEncodingResult {
        final float[] embedding;
        final double rawNorm;
        final double normalizedNorm;
        final String tokenizerHash;

        TextEncodingResult(
            float[] embedding,
            double rawNorm,
            double normalizedNorm,
            String tokenizerHash
        ) {
            this.embedding = embedding;
            this.rawNorm = rawNorm;
            this.normalizedNorm = normalizedNorm;
            this.tokenizerHash = tokenizerHash;
        }
    }

    static final class ImageEncodingResult {
        final float[] embedding;
        final double rawNorm;
        final double normalizedNorm;

        ImageEncodingResult(float[] embedding, double rawNorm, double normalizedNorm) {
            this.embedding = embedding;
            this.rawNorm = rawNorm;
            this.normalizedNorm = normalizedNorm;
        }
    }

    static final class TextEncodingException extends Exception {
        enum Stage {
            TOKENIZATION,
            INFERENCE
        }

        final Stage stage;

        TextEncodingException(Stage stage, String message, Throwable cause) {
            super(message, cause);
            this.stage = stage;
        }
    }

    static final class ImageEncodingException extends Exception {
        enum Stage {
            PREPROCESSING,
            INFERENCE
        }

        final Stage stage;

        ImageEncodingException(Stage stage, String message, Throwable cause) {
            super(message, cause);
            this.stage = stage;
        }
    }
}
