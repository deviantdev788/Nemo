package com.nemo.app;

import android.content.ContentResolver;
import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.media.ExifInterface;
import android.net.Uri;
import android.util.Log;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.google.android.gms.tasks.Tasks;
import com.google.mlkit.vision.common.InputImage;
import com.google.mlkit.vision.text.Text;
import com.google.mlkit.vision.text.TextRecognition;
import com.google.mlkit.vision.text.TextRecognizer;
import com.google.mlkit.vision.text.latin.TextRecognizerOptions;

import org.json.JSONObject;

import java.io.InputStream;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

/**
 * On-device ML Kit OCR runner with bounded bitmap downsampling and EXIF rotation handling.
 */
final class OcrManager {
    private static final String TAG = "NemoOcr";
    private static final int MAX_IMAGE_DIMENSION = 1600;
    private static final long OCR_TIMEOUT_SECONDS = 15L;

    private final ExecutorService executor = Executors.newSingleThreadExecutor(r -> {
        Thread thread = new Thread(r, "nemo-ocr-worker");
        thread.setPriority(Thread.MIN_PRIORITY);
        return thread;
    });

    private volatile TextRecognizer textRecognizer;

    private synchronized TextRecognizer getRecognizer() {
        if (textRecognizer == null) {
            textRecognizer = TextRecognition.getClient(TextRecognizerOptions.DEFAULT_OPTIONS);
        }
        return textRecognizer;
    }

    ExecutorService getExecutor() {
        return executor;
    }

    JSArray processBatch(Context context, JSArray items) {
        JSArray results = new JSArray();
        if (items == null) {
            return results;
        }

        for (int i = 0; i < items.length(); i++) {
            JSONObject entry = items.optJSONObject(i);
            if (entry == null) continue;

            String id = entry.optString("id", "");
            String uriText = entry.optString("uri", "");
            String mimeType = entry.optString("mimeType", "");

            JSObject result = recognizeSingle(context, id, uriText, mimeType);
            results.put(result);
        }
        return results;
    }

    JSObject recognizeFromBytes(String id, byte[] bytes) {
        JSObject result = new JSObject();
        result.put("id", id);

        if (bytes == null || bytes.length == 0) {
            result.put("status", "unreadable");
            result.put("text", "");
            result.put("error", "Empty image payload.");
            return result;
        }

        Bitmap bitmap = null;
        try {
            BitmapFactory.Options bounds = new BitmapFactory.Options();
            bounds.inJustDecodeBounds = true;
            BitmapFactory.decodeByteArray(bytes, 0, bytes.length, bounds);

            if (bounds.outWidth <= 0 || bounds.outHeight <= 0) {
                result.put("status", "unsupported");
                result.put("text", "");
                result.put("error", "Image format could not be decoded.");
                return result;
            }

            BitmapFactory.Options decodeOptions = new BitmapFactory.Options();
            decodeOptions.inSampleSize = computeSampleSize(bounds.outWidth, bounds.outHeight);
            decodeOptions.inPreferredConfig = Bitmap.Config.ARGB_8888;
            bitmap = BitmapFactory.decodeByteArray(bytes, 0, bytes.length, decodeOptions);

            if (bitmap == null) {
                result.put("status", "unreadable");
                result.put("text", "");
                result.put("error", "Bitmap decoding returned null.");
                return result;
            }

            String extracted = runRecognizer(bitmap, 0);
            result.put("status", extracted.isEmpty() ? "empty" : "done");
            result.put("text", extracted);
            return result;
        } catch (Exception error) {
            Log.w(TAG, "Byte OCR failed for " + id, error);
            result.put("status", "error");
            result.put("text", "");
            result.put("error", error.getMessage());
            return result;
        } finally {
            if (bitmap != null && !bitmap.isRecycled()) {
                bitmap.recycle();
            }
        }
    }

    private JSObject recognizeSingle(Context context, String id, String uriText, String mimeType) {
        JSObject result = new JSObject();
        result.put("id", id);
        result.put("uri", uriText);

        if (uriText == null || uriText.trim().isEmpty()) {
            result.put("status", "unreadable");
            result.put("text", "");
            result.put("error", "Missing image URI.");
            return result;
        }

        if (mimeType != null && !mimeType.isEmpty() && !mimeType.startsWith("image/")) {
            result.put("status", "unsupported");
            result.put("text", "");
            result.put("error", "Non-image media skipped.");
            return result;
        }

        Uri uri = Uri.parse(uriText);
        ContentResolver resolver = context.getContentResolver();
        Bitmap bitmap = null;

        try {
            BitmapFactory.Options bounds = new BitmapFactory.Options();
            bounds.inJustDecodeBounds = true;
            try (InputStream boundsStream = resolver.openInputStream(uri)) {
                if (boundsStream == null) {
                    result.put("status", "unreadable");
                    result.put("text", "");
                    result.put("error", "Could not open image stream.");
                    return result;
                }
                BitmapFactory.decodeStream(boundsStream, null, bounds);
            }

            if (bounds.outWidth <= 0 || bounds.outHeight <= 0) {
                result.put("status", "unsupported");
                result.put("text", "");
                result.put("error", "Unsupported or corrupt image dimensions.");
                return result;
            }

            int rotationDegrees = readExifRotation(resolver, uri);

            BitmapFactory.Options decodeOptions = new BitmapFactory.Options();
            decodeOptions.inSampleSize = computeSampleSize(bounds.outWidth, bounds.outHeight);
            decodeOptions.inPreferredConfig = Bitmap.Config.ARGB_8888;

            try (InputStream decodeStream = resolver.openInputStream(uri)) {
                if (decodeStream == null) {
                    result.put("status", "unreadable");
                    result.put("text", "");
                    result.put("error", "Could not reopen image stream.");
                    return result;
                }
                bitmap = BitmapFactory.decodeStream(decodeStream, null, decodeOptions);
            }

            if (bitmap == null) {
                result.put("status", "unreadable");
                result.put("text", "");
                result.put("error", "Could not decode bitmap.");
                return result;
            }

            String extracted = runRecognizer(bitmap, rotationDegrees);
            result.put("status", extracted.isEmpty() ? "empty" : "done");
            result.put("text", extracted);
            return result;
        } catch (SecurityException permissionError) {
            Log.w(TAG, "Permission denied reading image for OCR: " + uriText, permissionError);
            result.put("status", "error");
            result.put("text", "");
            result.put("error", "Permission denied reading image.");
            return result;
        } catch (OutOfMemoryError oom) {
            Log.e(TAG, "OutOfMemory during OCR for " + uriText, oom);
            result.put("status", "error");
            result.put("text", "");
            result.put("error", "Image too large to decode for OCR.");
            return result;
        } catch (Exception error) {
            Log.w(TAG, "OCR failed for " + uriText, error);
            result.put("status", "error");
            result.put("text", "");
            result.put("error", error.getMessage());
            return result;
        } finally {
            if (bitmap != null && !bitmap.isRecycled()) {
                bitmap.recycle();
            }
        }
    }

    private String runRecognizer(Bitmap bitmap, int rotationDegrees) throws Exception {
        InputImage image = InputImage.fromBitmap(bitmap, rotationDegrees);
        Text visionText = Tasks.await(
            getRecognizer().process(image),
            OCR_TIMEOUT_SECONDS,
            TimeUnit.SECONDS
        );
        if (visionText == null || visionText.getText() == null) {
            return "";
        }
        return visionText.getText().trim();
    }

    private static int computeSampleSize(int width, int height) {
        int sampleSize = 1;
        while ((width / sampleSize) > MAX_IMAGE_DIMENSION || (height / sampleSize) > MAX_IMAGE_DIMENSION) {
            sampleSize *= 2;
        }
        return sampleSize;
    }

    private static int readExifRotation(ContentResolver resolver, Uri uri) {
        try (InputStream exifStream = resolver.openInputStream(uri)) {
            if (exifStream == null) return 0;
            ExifInterface exif = new ExifInterface(exifStream);
            int orientation = exif.getAttributeInt(
                ExifInterface.TAG_ORIENTATION,
                ExifInterface.ORIENTATION_NORMAL
            );
            return switch (orientation) {
                case ExifInterface.ORIENTATION_ROTATE_90 -> 90;
                case ExifInterface.ORIENTATION_ROTATE_180 -> 180;
                case ExifInterface.ORIENTATION_ROTATE_270 -> 270;
                default -> 0;
            };
        } catch (Exception ignored) {
            return 0;
        }
    }
}
