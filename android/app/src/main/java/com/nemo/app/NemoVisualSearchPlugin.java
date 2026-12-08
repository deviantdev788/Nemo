package com.nemo.app;

import android.util.Log;
import android.net.Uri;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONException;

import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

@CapacitorPlugin(name = "NemoVisualSearch")
public class NemoVisualSearchPlugin extends Plugin {
    private static final String TAG = "NemoVisualSearch";

    private final ExecutorService executor = Executors.newSingleThreadExecutor(r -> {
        Thread thread = new Thread(r, "nemo-visual-search");
        thread.setPriority(Thread.MIN_PRIORITY);
        return thread;
    });

    private TinyClipEngine engine;

    @PluginMethod
    public void getModelInfo(PluginCall call) {
        try {
            executor.execute(() -> {
                try {
                    if (engine == null) {
                        engine = new TinyClipEngine(getContext().getAssets());
                    }
                    call.resolve(engine.getModelInfo());
                } catch (Exception error) {
                    Log.e(TAG, "Failed to inspect TinyCLIP models", error);
                    call.reject("Failed to inspect TinyCLIP models: " + error.getMessage());
                }
            });
        } catch (RuntimeException error) {
            Log.e(TAG, "Could not schedule TinyCLIP model inspection", error);
            call.reject("Could not schedule TinyCLIP model inspection: " + error.getMessage());
        }
    }

    @PluginMethod
    public void runTokenizerDiagnostics(PluginCall call) {
        try {
            executor.execute(() -> {
                try {
                    call.resolve(TinyClipTokenizerDiagnostics.run(getContext().getAssets()));
                } catch (UnsatisfiedLinkError error) {
                    Log.e(TAG, "DJL tokenizer native library failed to load", error);
                    call.reject("DJL tokenizer native library failed to load: "
                        + error.getMessage());
                } catch (Exception error) {
                    Log.e(TAG, "Failed to run TinyCLIP tokenizer diagnostics", error);
                    call.reject("Failed to run TinyCLIP tokenizer diagnostics: "
                        + error.getMessage());
                }
            });
        } catch (RuntimeException error) {
            Log.e(TAG, "Could not schedule TinyCLIP tokenizer diagnostics", error);
            call.reject("Could not schedule TinyCLIP tokenizer diagnostics: "
                + error.getMessage());
        }
    }

    @PluginMethod
    public void diagnoseTextEncoding(PluginCall call) {
        String query = call.getString("query");
        if (query == null || query.trim().isEmpty()) {
            call.resolve(textEncodingFailure(
                TinyClipEngine.TextEncodingException.Stage.TOKENIZATION,
                "Enter a non-empty text query."
            ));
            return;
        }

        try {
            executor.execute(() -> {
                try {
                    if (engine == null) {
                        engine = new TinyClipEngine(getContext().getAssets());
                    }
                    TinyClipEngine.TextEncodingResult encoding = engine.encodeText(query);
                    JSArray dimensions = new JSArray();
                    dimensions.put(1);
                    dimensions.put(encoding.embedding.length);
                    JSArray embedding = new JSArray();
                    try {
                        for (float value : encoding.embedding) {
                            embedding.put(value);
                        }
                    } catch (JSONException error) {
                        throw new IllegalStateException(
                            "Could not serialize text embedding.", error);
                    }

                    JSObject result = new JSObject();
                    result.put("tokenizationSucceeded", true);
                    result.put("inferenceSucceeded", true);
                    result.put("outputDimensions", dimensions);
                    result.put("rawEmbeddingNorm", encoding.rawNorm);
                    result.put("normalizedEmbeddingNorm", encoding.normalizedNorm);
                    result.put("allValuesFinite", true);
                    result.put("tokenizerSha256", encoding.tokenizerHash);
                    result.put("embedding", embedding);
                    call.resolve(result);
                } catch (TinyClipEngine.TextEncodingException error) {
                    Log.e(TAG, "TinyCLIP text encoding diagnostic failed", error);
                    call.resolve(textEncodingFailure(error.stage, error.getMessage()));
                } catch (RuntimeException | UnsatisfiedLinkError error) {
                    Log.e(TAG, "Unexpected TinyCLIP text encoding failure", error);
                    call.reject("Unexpected TinyCLIP text encoding failure: "
                        + error.getMessage());
                }
            });
        } catch (RuntimeException error) {
            Log.e(TAG, "Could not schedule TinyCLIP text encoding diagnostic", error);
            call.reject("Could not schedule TinyCLIP text encoding diagnostic: "
                + error.getMessage());
        }
    }

    @PluginMethod
    public void diagnoseImageEncoding(PluginCall call) {
        String uriText = call.getString("uri");
        if (uriText == null || uriText.trim().isEmpty()) {
            call.resolve(imageEncodingFailure(
                TinyClipEngine.ImageEncodingException.Stage.PREPROCESSING,
                "Select a gallery image first."
            ));
            return;
        }

        Uri uri = Uri.parse(uriText);
        if (!"content".equalsIgnoreCase(uri.getScheme())) {
            call.resolve(imageEncodingFailure(
                TinyClipEngine.ImageEncodingException.Stage.PREPROCESSING,
                "Image inference requires a gallery Content URI."
            ));
            return;
        }

        try {
            executor.execute(() -> {
                try {
                    if (engine == null) {
                        engine = new TinyClipEngine(getContext().getAssets());
                    }
                    TinyClipEngine.ImageEncodingResult encoding =
                        engine.encodeImage(getContext().getContentResolver(), uri);
                    JSArray inputDimensions = new JSArray();
                    inputDimensions.put(1);
                    inputDimensions.put(3);
                    inputDimensions.put(TinyClipImagePreprocessor.IMAGE_SIZE);
                    inputDimensions.put(TinyClipImagePreprocessor.IMAGE_SIZE);
                    JSArray outputDimensions = new JSArray();
                    outputDimensions.put(1);
                    outputDimensions.put(encoding.embedding.length);
                    JSArray embedding = new JSArray();
                    try {
                        for (float value : encoding.embedding) {
                            embedding.put(value);
                        }
                    } catch (JSONException error) {
                        throw new IllegalStateException(
                            "Could not serialize image embedding.", error);
                    }

                    JSObject result = new JSObject();
                    result.put("preprocessingSucceeded", true);
                    result.put("inferenceSucceeded", true);
                    result.put("inputDimensions", inputDimensions);
                    result.put("outputDimensions", outputDimensions);
                    result.put("rawEmbeddingNorm", encoding.rawNorm);
                    result.put("normalizedEmbeddingNorm", encoding.normalizedNorm);
                    result.put("allValuesFinite", true);
                    result.put("preprocessingParityAvailable", false);
                    result.put("preprocessingParityResult", "Unavailable");
                    result.put("preprocessingParityReason",
                        "No pinned Transformers 4.46.3 pixel reference fixture is packaged.");
                    result.put("embedding", embedding);
                    call.resolve(result);
                } catch (TinyClipEngine.ImageEncodingException error) {
                    Log.e(TAG, "TinyCLIP image encoding diagnostic failed", error);
                    call.resolve(imageEncodingFailure(error.stage, error.getMessage()));
                } catch (RuntimeException | UnsatisfiedLinkError error) {
                    Log.e(TAG, "Unexpected TinyCLIP image encoding failure", error);
                    call.resolve(imageEncodingFailure(
                        TinyClipEngine.ImageEncodingException.Stage.PREPROCESSING,
                        "Image diagnostic failed: " + error.getMessage()
                    ));
                }
            });
        } catch (RuntimeException error) {
            Log.e(TAG, "Could not schedule TinyCLIP image encoding diagnostic", error);
            call.reject("Could not schedule TinyCLIP image encoding diagnostic: "
                + error.getMessage());
        }
    }

    private JSObject textEncodingFailure(
        TinyClipEngine.TextEncodingException.Stage stage,
        String message
    ) {
        JSObject result = new JSObject();
        boolean tokenizationSucceeded =
            stage == TinyClipEngine.TextEncodingException.Stage.INFERENCE;
        result.put("tokenizationSucceeded", tokenizationSucceeded);
        result.put("inferenceSucceeded", false);
        result.put("outputDimensions", new JSArray());
        result.put("allValuesFinite", false);
        if (tokenizationSucceeded) {
            result.put("tokenizationError", "");
            result.put("inferenceError", message);
        } else {
            result.put("tokenizationError", message);
            result.put("inferenceError", "Not run because tokenization failed.");
        }
        return result;
    }

    private JSObject imageEncodingFailure(
        TinyClipEngine.ImageEncodingException.Stage stage,
        String message
    ) {
        JSObject result = new JSObject();
        boolean preprocessingSucceeded =
            stage == TinyClipEngine.ImageEncodingException.Stage.INFERENCE;
        result.put("preprocessingSucceeded", preprocessingSucceeded);
        result.put("inferenceSucceeded", false);
        result.put("inputDimensions", new JSArray());
        result.put("outputDimensions", new JSArray());
        result.put("allValuesFinite", false);
        result.put("preprocessingParityAvailable", false);
        result.put("preprocessingParityResult", "Unavailable");
        result.put("preprocessingParityReason",
            "No pinned Transformers 4.46.3 pixel reference fixture is packaged.");
        if (preprocessingSucceeded) {
            result.put("preprocessingError", "");
            result.put("inferenceError", message);
        } else {
            result.put("preprocessingError", message);
            result.put("inferenceError", "Not run because image preprocessing failed.");
        }
        return result;
    }

    @Override
    protected void handleOnDestroy() {
        try {
            executor.execute(() -> {
                if (engine != null) {
                    engine.close();
                    engine = null;
                }
            });
            executor.shutdown();
        } catch (RuntimeException error) {
            Log.e(TAG, "Failed to schedule TinyCLIP resource cleanup", error);
            executor.shutdown();
        }
        super.handleOnDestroy();
    }
}
