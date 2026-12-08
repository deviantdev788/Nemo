package com.nemo.app;

import android.content.ContentResolver;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.BitmapRegionDecoder;
import android.graphics.Canvas;
import android.graphics.Movie;
import android.graphics.Rect;
import android.media.ExifInterface;
import android.net.Uri;
import android.util.Log;

import java.io.BufferedInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.Locale;

final class TinyClipImagePreprocessor {
    static final int IMAGE_SIZE = 224;
    static final int PIXEL_COUNT = IMAGE_SIZE * IMAGE_SIZE;
    static final int INPUT_BYTES = PIXEL_COUNT * 3 * Float.BYTES;

    private static final String TAG = "TinyClipImagePreprocessor";
    private static final int MAX_DECODE_REGION_DIMENSION = 512;
    private static final long MAX_GIF_PIXEL_COUNT = 4L * 1024 * 1024;
    private static final float[] MEAN = {0.48145466f, 0.4578275f, 0.40821073f};
    private static final float[] STD = {0.26862954f, 0.26130258f, 0.27577711f};

    private TinyClipImagePreprocessor() {}

    static void preprocess(
        ContentResolver resolver,
        Uri uri,
        ByteBuffer output
    ) throws IOException {
        if (resolver == null || uri == null || output == null) {
            throw new IllegalArgumentException("Image resolver, URI, and output buffer are required.");
        }
        if (output.capacity() < INPUT_BYTES) {
            throw new IllegalArgumentException("Image input buffer is too small.");
        }

        if (isGif(resolver, uri)) {
            preprocessGif(resolver, uri, output);
            return;
        }

        BitmapFactory.Options bounds = new BitmapFactory.Options();
        bounds.inJustDecodeBounds = true;
        try (InputStream stream = openImageStream(resolver, uri)) {
            BitmapFactory.decodeStream(stream, null, bounds);
        }
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) {
            throw new IOException("Image has unsupported or corrupt dimensions.");
        }

        int orientation = readExifOrientation(resolver, uri);
        boolean swapsDimensions = orientation >= 5 && orientation <= 8;
        int orientedWidth = swapsDimensions ? bounds.outHeight : bounds.outWidth;
        int orientedHeight = swapsDimensions ? bounds.outWidth : bounds.outHeight;
        ResizeDimensions resized = computeResizeDimensions(orientedWidth, orientedHeight);
        int cropLeft = centerCropOffset(resized.width);
        int cropTop = centerCropOffset(resized.height);
        DecodeRegion region = computeDecodeRegion(
            bounds.outWidth,
            bounds.outHeight,
            orientation,
            orientedWidth,
            orientedHeight,
            resized,
            cropLeft,
            cropTop
        );
        int sampleSize = computeSampleSize(region.width(), region.height());

        BitmapRegionDecoder decoder = null;
        Bitmap bitmap = null;
        int[] sourcePixels = null;
        try (InputStream stream = openImageStream(resolver, uri)) {
            decoder = BitmapRegionDecoder.newInstance(stream, false);
            if (decoder == null) {
                throw new IOException("Android could not create an image region decoder.");
            }

            BitmapFactory.Options decodeOptions = new BitmapFactory.Options();
            decodeOptions.inSampleSize = sampleSize;
            decodeOptions.inPreferredConfig = Bitmap.Config.ARGB_8888;
            bitmap = decoder.decodeRegion(
                new Rect(region.left, region.top, region.right, region.bottom),
                decodeOptions
            );
            if (bitmap == null) {
                throw new IOException("Android could not decode the image crop.");
            }

            int decodedWidth = bitmap.getWidth();
            int decodedHeight = bitmap.getHeight();
            if (decodedWidth <= 0 || decodedHeight <= 0
                || (long) decodedWidth * decodedHeight > (long) MAX_DECODE_REGION_DIMENSION
                    * MAX_DECODE_REGION_DIMENSION * 2) {
                throw new IOException("Decoded image crop has invalid dimensions.");
            }
            sourcePixels = new int[decodedWidth * decodedHeight];
            bitmap.getPixels(
                sourcePixels,
                0,
                decodedWidth,
                0,
                0,
                decodedWidth,
                decodedHeight
            );

            writeResampledNchw(
                output,
                sourcePixels,
                decodedWidth,
                decodedHeight,
                region,
                bounds.outWidth,
                bounds.outHeight,
                orientation,
                orientedWidth,
                orientedHeight,
                resized,
                cropLeft,
                cropTop
            );
        } finally {
            if (bitmap != null && !bitmap.isRecycled()) {
                bitmap.recycle();
            }
            if (decoder != null) {
                decoder.recycle();
            }
        }
    }

    private static boolean isGif(ContentResolver resolver, Uri uri) {
        String mimeType = resolver.getType(uri);
        if (mimeType != null) {
            String normalizedMimeType = mimeType.split(";", 2)[0].trim();
            if ("image/gif".equalsIgnoreCase(normalizedMimeType)) {
                return true;
            }
        }

        String path = uri.getPath();
        return path != null && path.toLowerCase(Locale.ROOT).endsWith(".gif");
    }

    private static void preprocessGif(
        ContentResolver resolver,
        Uri uri,
        ByteBuffer output
    ) throws IOException {
        Movie movie;
        try (BufferedInputStream stream = new BufferedInputStream(
            openImageStream(resolver, uri)
        )) {
            stream.mark(10);
            int[] dimensions = readGifDimensions(stream);
            stream.reset();
            if ((long) dimensions[0] * dimensions[1] > MAX_GIF_PIXEL_COUNT) {
                throw new IOException("GIF dimensions exceed the supported decode limit.");
            }
            movie = Movie.decodeStream(stream);
        }
        if (movie == null || movie.width() <= 0 || movie.height() <= 0) {
            throw new IOException("Android could not decode the GIF first frame.");
        }

        int rawWidth = movie.width();
        int rawHeight = movie.height();
        int orientation = readExifOrientation(resolver, uri);
        boolean swapsDimensions = orientation >= 5 && orientation <= 8;
        int orientedWidth = swapsDimensions ? rawHeight : rawWidth;
        int orientedHeight = swapsDimensions ? rawWidth : rawHeight;
        ResizeDimensions resized = computeResizeDimensions(orientedWidth, orientedHeight);
        int cropLeft = centerCropOffset(resized.width);
        int cropTop = centerCropOffset(resized.height);
        DecodeRegion region = computeDecodeRegion(
            rawWidth,
            rawHeight,
            orientation,
            orientedWidth,
            orientedHeight,
            resized,
            cropLeft,
            cropTop
        );
        int sampleSize = computeSampleSize(region.width(), region.height());
        int decodedWidth = Math.max(
            1,
            (int) Math.ceil(region.width() / (double) sampleSize)
        );
        int decodedHeight = Math.max(
            1,
            (int) Math.ceil(region.height() / (double) sampleSize)
        );
        if ((long) decodedWidth * decodedHeight
            > (long) MAX_DECODE_REGION_DIMENSION * MAX_DECODE_REGION_DIMENSION * 2) {
            throw new IOException("Decoded GIF crop has invalid dimensions.");
        }

        Bitmap frameRegion = null;
        try {
            frameRegion = Bitmap.createBitmap(
                decodedWidth,
                decodedHeight,
                Bitmap.Config.ARGB_8888
            );
            Canvas canvas = new Canvas(frameRegion);
            float decodedScaleX = decodedWidth / (float) region.width();
            float decodedScaleY = decodedHeight / (float) region.height();
            canvas.scale(decodedScaleX, decodedScaleY);
            canvas.translate(-region.left, -region.top);

            movie.setTime(0);
            movie.draw(canvas, 0, 0);

            int[] sourcePixels = new int[decodedWidth * decodedHeight];
            frameRegion.getPixels(
                sourcePixels,
                0,
                decodedWidth,
                0,
                0,
                decodedWidth,
                decodedHeight
            );
            writeResampledNchw(
                output,
                sourcePixels,
                decodedWidth,
                decodedHeight,
                region,
                rawWidth,
                rawHeight,
                orientation,
                orientedWidth,
                orientedHeight,
                resized,
                cropLeft,
                cropTop
            );
        } finally {
            if (frameRegion != null && !frameRegion.isRecycled()) {
                frameRegion.recycle();
            }
        }
    }

    private static int[] readGifDimensions(InputStream stream) throws IOException {
        byte[] header = new byte[10];
        int offset = 0;
        while (offset < header.length) {
            int read = stream.read(header, offset, header.length - offset);
            if (read < 0) {
                throw new IOException("GIF header is truncated.");
            }
            offset += read;
        }

        boolean validSignature =
            header[0] == 'G' && header[1] == 'I' && header[2] == 'F'
                && header[3] == '8'
                && (header[4] == '7' || header[4] == '9')
                && header[5] == 'a';
        int width = (header[6] & 0xff) | ((header[7] & 0xff) << 8);
        int height = (header[8] & 0xff) | ((header[9] & 0xff) << 8);
        if (!validSignature || width <= 0 || height <= 0) {
            throw new IOException("GIF header is invalid.");
        }
        return new int[] {width, height};
    }

    static ResizeDimensions computeResizeDimensions(int width, int height) {
        if (width <= 0 || height <= 0) {
            throw new IllegalArgumentException("Image dimensions must be positive.");
        }
        if (width <= height) {
            return new ResizeDimensions(
                IMAGE_SIZE,
                (int) (IMAGE_SIZE * (double) height / width)
            );
        }
        return new ResizeDimensions(
            (int) (IMAGE_SIZE * (double) width / height),
            IMAGE_SIZE
        );
    }

    static int centerCropOffset(int resizedEdge) {
        if (resizedEdge < IMAGE_SIZE) {
            throw new IllegalArgumentException(
                "Resized image edge cannot be smaller than the crop.");
        }
        return (int) Math.rint((resizedEdge - IMAGE_SIZE) / 2.0);
    }

    static void writeNormalizedNchw(ByteBuffer output, int[] rgbPixels) {
        if (output == null || output.capacity() < INPUT_BYTES) {
            throw new IllegalArgumentException("Image input buffer is missing or too small.");
        }
        if (rgbPixels == null || rgbPixels.length != PIXEL_COUNT) {
            throw new IllegalArgumentException("Expected exactly 224x224 RGB pixels.");
        }

        output.order(ByteOrder.nativeOrder());
        output.clear();
        for (int index = 0; index < PIXEL_COUNT; index++) {
            int pixel = rgbPixels[index];
            float red = ((pixel >>> 16) & 0xff) / 255.0f;
            float green = ((pixel >>> 8) & 0xff) / 255.0f;
            float blue = (pixel & 0xff) / 255.0f;
            output.putFloat(index * Float.BYTES, (red - MEAN[0]) / STD[0]);
            output.putFloat((PIXEL_COUNT + index) * Float.BYTES,
                (green - MEAN[1]) / STD[1]);
            output.putFloat((2 * PIXEL_COUNT + index) * Float.BYTES,
                (blue - MEAN[2]) / STD[2]);
        }
        output.position(0);
        output.limit(INPUT_BYTES);
    }

    private static InputStream openImageStream(
        ContentResolver resolver,
        Uri uri
    ) throws IOException {
        InputStream stream = resolver.openInputStream(uri);
        if (stream == null) {
            throw new IOException("Android could not open the image content URI.");
        }
        return stream;
    }

    private static int readExifOrientation(ContentResolver resolver, Uri uri) throws IOException {
        try (InputStream stream = openImageStream(resolver, uri)) {
            int orientation = new ExifInterface(stream).getAttributeInt(
                ExifInterface.TAG_ORIENTATION,
                ExifInterface.ORIENTATION_NORMAL
            );
            return orientation >= 1 && orientation <= 8
                ? orientation
                : ExifInterface.ORIENTATION_NORMAL;
        } catch (IOException error) {
            Log.w(TAG, "Could not read EXIF orientation; using normal orientation.", error);
            return ExifInterface.ORIENTATION_NORMAL;
        }
    }

    private static DecodeRegion computeDecodeRegion(
        int rawWidth,
        int rawHeight,
        int orientation,
        int orientedWidth,
        int orientedHeight,
        ResizeDimensions resized,
        int cropLeft,
        int cropTop
    ) {
        double scaleX = orientedWidth / (double) resized.width;
        double scaleY = orientedHeight / (double) resized.height;
        int minX = (int) Math.floor(
            sourceCoordinate(cropLeft, scaleX) - 2 * scaleX
        );
        int maxX = (int) Math.ceil(
            sourceCoordinate(cropLeft + IMAGE_SIZE - 1, scaleX) + 2 * scaleX
        );
        int minY = (int) Math.floor(
            sourceCoordinate(cropTop, scaleY) - 2 * scaleY
        );
        int maxY = (int) Math.ceil(
            sourceCoordinate(cropTop + IMAGE_SIZE - 1, scaleY) + 2 * scaleY
        );

        minX = clamp(minX, 0, orientedWidth - 1);
        maxX = clamp(maxX, 0, orientedWidth - 1);
        minY = clamp(minY, 0, orientedHeight - 1);
        maxY = clamp(maxY, 0, orientedHeight - 1);

        double rawMinX = Double.POSITIVE_INFINITY;
        double rawMaxX = Double.NEGATIVE_INFINITY;
        double rawMinY = Double.POSITIVE_INFINITY;
        double rawMaxY = Double.NEGATIVE_INFINITY;
        for (int xIndex = 0; xIndex < 2; xIndex++) {
            double x = xIndex == 0 ? minX : maxX;
            for (int yIndex = 0; yIndex < 2; yIndex++) {
                double y = yIndex == 0 ? minY : maxY;
                rawMinX = Math.min(
                    rawMinX,
                    mapOrientedToRawX(x, y, orientation, rawWidth)
                );
                rawMaxX = Math.max(
                    rawMaxX,
                    mapOrientedToRawX(x, y, orientation, rawWidth)
                );
                rawMinY = Math.min(
                    rawMinY,
                    mapOrientedToRawY(x, y, orientation, rawHeight)
                );
                rawMaxY = Math.max(
                    rawMaxY,
                    mapOrientedToRawY(x, y, orientation, rawHeight)
                );
            }
        }

        int left = clamp((int) Math.floor(rawMinX), 0, rawWidth - 1);
        int top = clamp((int) Math.floor(rawMinY), 0, rawHeight - 1);
        int right = clamp((int) Math.ceil(rawMaxX) + 1, left + 1, rawWidth);
        int bottom = clamp((int) Math.ceil(rawMaxY) + 1, top + 1, rawHeight);
        return new DecodeRegion(left, top, right, bottom);
    }

    private static int computeSampleSize(int width, int height) {
        int sampleSize = 1;
        while (Math.max(width, height) / sampleSize > MAX_DECODE_REGION_DIMENSION) {
            sampleSize *= 2;
        }
        return sampleSize;
    }

    private static void writeResampledNchw(
        ByteBuffer output,
        int[] pixels,
        int decodedWidth,
        int decodedHeight,
        DecodeRegion region,
        int rawWidth,
        int rawHeight,
        int orientation,
        int orientedWidth,
        int orientedHeight,
        ResizeDimensions resized,
        int cropLeft,
        int cropTop
    ) {
        output.order(ByteOrder.nativeOrder());
        output.clear();
        double scaleX = orientedWidth / (double) resized.width;
        double scaleY = orientedHeight / (double) resized.height;
        double decodedScaleX = decodedWidth / (double) region.width();
        double decodedScaleY = decodedHeight / (double) region.height();
        boolean swapsAxes = orientation >= 5 && orientation <= 8;
        double filterScaleX = Math.max(
            1.0,
            scaleX * (swapsAxes ? decodedScaleY : decodedScaleX)
        );
        double filterScaleY = Math.max(
            1.0,
            scaleY * (swapsAxes ? decodedScaleX : decodedScaleY)
        );

        for (int y = 0; y < IMAGE_SIZE; y++) {
            double sourceY = sourceCoordinate(cropTop + y, scaleY);
            for (int x = 0; x < IMAGE_SIZE; x++) {
                double sourceX = sourceCoordinate(cropLeft + x, scaleX);
                double decodedX =
                    (mapOrientedToRawX(sourceX, sourceY, orientation, rawWidth)
                        - region.left + 0.5) * decodedScaleX - 0.5;
                double decodedY =
                    (mapOrientedToRawY(sourceX, sourceY, orientation, rawHeight)
                        - region.top + 0.5) * decodedScaleY - 0.5;
                int pixel = sampleBicubic(
                    pixels,
                    decodedWidth,
                    decodedHeight,
                    decodedX,
                    decodedY,
                    filterScaleX,
                    filterScaleY
                );
                int index = y * IMAGE_SIZE + x;
                float red = ((pixel >>> 16) & 0xff) / 255.0f;
                float green = ((pixel >>> 8) & 0xff) / 255.0f;
                float blue = (pixel & 0xff) / 255.0f;
                output.putFloat(index * Float.BYTES, (red - MEAN[0]) / STD[0]);
                output.putFloat((PIXEL_COUNT + index) * Float.BYTES,
                    (green - MEAN[1]) / STD[1]);
                output.putFloat((2 * PIXEL_COUNT + index) * Float.BYTES,
                    (blue - MEAN[2]) / STD[2]);
            }
        }
        output.position(0);
        output.limit(INPUT_BYTES);
    }

    private static double sourceCoordinate(int resizedIndex, double scale) {
        return (resizedIndex + 0.5) * scale - 0.5;
    }

    private static int sampleBicubic(
        int[] pixels,
        int width,
        int height,
        double x,
        double y,
        double filterScaleX,
        double filterScaleY
    ) {
        int minX = (int) Math.floor(x - 2 * filterScaleX);
        int maxX = (int) Math.ceil(x + 2 * filterScaleX);
        int minY = (int) Math.floor(y - 2 * filterScaleY);
        int maxY = (int) Math.ceil(y + 2 * filterScaleY);
        double red = 0;
        double green = 0;
        double blue = 0;
        double totalWeight = 0;

        for (int sourceY = minY; sourceY <= maxY; sourceY++) {
            int boundedY = clamp(sourceY, 0, height - 1);
            double wy = cubicWeight((y - sourceY) / filterScaleY);
            for (int sourceX = minX; sourceX <= maxX; sourceX++) {
                int boundedX = clamp(sourceX, 0, width - 1);
                double weight = wy
                    * cubicWeight((x - sourceX) / filterScaleX);
                int pixel = pixels[boundedY * width + boundedX];
                red += ((pixel >>> 16) & 0xff) * weight;
                green += ((pixel >>> 8) & 0xff) * weight;
                blue += (pixel & 0xff) * weight;
                totalWeight += weight;
            }
        }
        if (totalWeight == 0) {
            throw new IllegalStateException("Bicubic image resampling produced zero weight.");
        }
        int r = clamp((int) Math.round(red / totalWeight), 0, 255);
        int g = clamp((int) Math.round(green / totalWeight), 0, 255);
        int b = clamp((int) Math.round(blue / totalWeight), 0, 255);
        return 0xff000000 | (r << 16) | (g << 8) | b;
    }

    private static double cubicWeight(double distance) {
        double x = Math.abs(distance);
        if (x <= 1) {
            return 1.5 * x * x * x - 2.5 * x * x + 1;
        }
        if (x < 2) {
            return -0.5 * x * x * x + 2.5 * x * x - 4 * x + 2;
        }
        return 0;
    }

    static double mapOrientedToRawX(
        double x,
        double y,
        int orientation,
        int rawWidth
    ) {
        switch (orientation) {
            case 2:
            case 3:
                return rawWidth - 1 - x;
            case 4:
                return x;
            case 5:
            case 6:
                return y;
            case 7:
            case 8:
                return rawWidth - 1 - y;
            default:
                return x;
        }
    }

    static double mapOrientedToRawY(
        double x,
        double y,
        int orientation,
        int rawHeight
    ) {
        switch (orientation) {
            case 2:
                return y;
            case 3:
                return rawHeight - 1 - y;
            case 4:
                return rawHeight - 1 - y;
            case 5:
                return x;
            case 6:
            case 7:
                return rawHeight - 1 - x;
            case 8:
                return x;
            default:
                return y;
        }
    }

    private static int clamp(int value, int minimum, int maximum) {
        return Math.max(minimum, Math.min(value, maximum));
    }

    static final class ResizeDimensions {
        final int width;
        final int height;

        ResizeDimensions(int width, int height) {
            this.width = width;
            this.height = height;
        }
    }

    private static final class DecodeRegion {
        final int left;
        final int top;
        final int right;
        final int bottom;

        DecodeRegion(int left, int top, int right, int bottom) {
            this.left = left;
            this.top = top;
            this.right = right;
            this.bottom = bottom;
        }

        int width() {
            return right - left;
        }

        int height() {
            return bottom - top;
        }
    }
}
