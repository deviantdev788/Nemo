package com.nemo.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.net.Uri;
import android.util.Base64;

import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;

import org.junit.Test;
import org.junit.runner.RunWith;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;

@RunWith(AndroidJUnit4.class)
public class TinyClipImagePreprocessorGifTest {
    private static final String TWO_FRAME_GIF =
        "R0lGODlhBAAEAPAAAP8AAP8AACH5BAAKAAAALAAAAAAEAAQAQAgJAAEIHEiwIICAACH5BAAKAAAALAAAAAAEAAQAwAAA/wAA/wgJAAEIHEiwIICAADs=";

    @Test
    public void animatedGifUsesItsFirstFrame() throws IOException {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        File file = writeFixture(
            context,
            "first-frame.gif",
            Base64.decode(TWO_FRAME_GIF, Base64.DEFAULT)
        );
        try {
            ByteBuffer input = preprocess(context, file);
            float firstFrameRed = input.getFloat(0);
            float bluePlane = input.getFloat(
                2 * TinyClipImagePreprocessor.PIXEL_COUNT * Float.BYTES
            );

            assertEquals(
                (1.0f - 0.48145466f) / 0.26862954f,
                firstFrameRed,
                0.02f
            );
            assertEquals(
                (0.0f - 0.40821073f) / 0.27577711f,
                bluePlane,
                0.02f
            );
        } finally {
            assertTrue(file.delete() || !file.exists());
        }
    }

    @Test
    public void staticPngAndJpegStillPreprocessAsRgb() throws IOException {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        int color = Color.rgb(64, 128, 192);
        for (Bitmap.CompressFormat format : new Bitmap.CompressFormat[] {
            Bitmap.CompressFormat.PNG,
            Bitmap.CompressFormat.JPEG
        }) {
            Bitmap bitmap = Bitmap.createBitmap(8, 8, Bitmap.Config.ARGB_8888);
            bitmap.eraseColor(color);
            File file = new File(
                context.getCacheDir(),
                format == Bitmap.CompressFormat.PNG ? "preprocess-test.png" : "preprocess-test.jpg"
            );
            try (FileOutputStream stream = new FileOutputStream(file)) {
                assertTrue(bitmap.compress(format, 100, stream));
            } finally {
                bitmap.recycle();
            }

            try {
                ByteBuffer input = preprocess(context, file);
                assertEquals(
                    (64 / 255.0f - 0.48145466f) / 0.26862954f,
                    input.getFloat(0),
                    0.04f
                );
                assertEquals(
                    (128 / 255.0f - 0.4578275f) / 0.26130258f,
                    input.getFloat(TinyClipImagePreprocessor.PIXEL_COUNT * Float.BYTES),
                    0.04f
                );
                assertEquals(
                    (192 / 255.0f - 0.40821073f) / 0.27577711f,
                    input.getFloat(2 * TinyClipImagePreprocessor.PIXEL_COUNT * Float.BYTES),
                    0.04f
                );
            } finally {
                assertTrue(file.delete() || !file.exists());
            }
        }
    }

    @Test
    public void malformedGifReturnsAnImageError() throws IOException {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        File file = writeFixture(context, "malformed.gif", new byte[] {
            'G', 'I', 'F', '8', '9', 'a', 1, 0, 1, 0
        });
        try {
            ByteBuffer input = ByteBuffer
                .allocateDirect(TinyClipImagePreprocessor.INPUT_BYTES)
                .order(ByteOrder.nativeOrder());

            try {
                TinyClipImagePreprocessor.preprocess(
                    context.getContentResolver(),
                    Uri.fromFile(file),
                    input
                );
                throw new AssertionError("Malformed GIF should not preprocess.");
            } catch (IOException expected) {
                assertTrue(expected.getMessage().contains("GIF"));
            }
        } finally {
            assertTrue(file.delete() || !file.exists());
        }
    }

    private static ByteBuffer preprocess(Context context, File file) throws IOException {
        ByteBuffer input = ByteBuffer
            .allocateDirect(TinyClipImagePreprocessor.INPUT_BYTES)
            .order(ByteOrder.nativeOrder());
        TinyClipImagePreprocessor.preprocess(
            context.getContentResolver(),
            Uri.fromFile(file),
            input
        );
        return input;
    }

    private static File writeFixture(Context context, String name, byte[] contents)
        throws IOException {
        File file = new File(context.getCacheDir(), name);
        try (FileOutputStream stream = new FileOutputStream(file)) {
            stream.write(contents);
        }
        return file;
    }
}
