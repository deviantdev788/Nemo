package com.nemo.app;

import static org.junit.Assert.assertEquals;

import java.nio.ByteBuffer;
import java.nio.ByteOrder;

import org.junit.Test;

public class TinyClipImagePreprocessorTest {

    @Test
    public void computeResizeDimensionsPreservesAspectRatioAndShortEdge() {
        TinyClipImagePreprocessor.ResizeDimensions landscape =
            TinyClipImagePreprocessor.computeResizeDimensions(640, 480);
        TinyClipImagePreprocessor.ResizeDimensions portrait =
            TinyClipImagePreprocessor.computeResizeDimensions(480, 640);

        assertEquals(298, landscape.width);
        assertEquals(224, landscape.height);
        assertEquals(224, portrait.width);
        assertEquals(298, portrait.height);
    }

    @Test
    public void centerCropOffsetUsesPillowStyleRoundedCenter() {
        assertEquals(37, TinyClipImagePreprocessor.centerCropOffset(298));
        assertEquals(38, TinyClipImagePreprocessor.centerCropOffset(299));
    }

    @Test
    public void exifOrientationMappingHandlesRotationAndMirroring() {
        assertEquals(
            0.0,
            TinyClipImagePreprocessor.mapOrientedToRawX(0, 0, 6, 400),
            0.0
        );
        assertEquals(
            299.0,
            TinyClipImagePreprocessor.mapOrientedToRawY(0, 0, 6, 300),
            0.0
        );
        assertEquals(
            399.0,
            TinyClipImagePreprocessor.mapOrientedToRawX(0, 0, 2, 400),
            0.0
        );
    }

    @Test
    public void writeNormalizedNchwUsesRgbChannelPlanesAndClipNormalization() {
        int[] pixels = new int[TinyClipImagePreprocessor.PIXEL_COUNT];
        java.util.Arrays.fill(pixels, 0xff804020);
        ByteBuffer input = ByteBuffer
            .allocateDirect(TinyClipImagePreprocessor.INPUT_BYTES)
            .order(ByteOrder.nativeOrder());

        TinyClipImagePreprocessor.writeNormalizedNchw(input, pixels);

        assertEquals(
            (128 / 255.0 - 0.48145466) / 0.26862954,
            input.getFloat(0),
            1e-6
        );
        assertEquals(
            (64 / 255.0 - 0.4578275) / 0.26130258,
            input.getFloat(TinyClipImagePreprocessor.PIXEL_COUNT * Float.BYTES),
            1e-6
        );
        assertEquals(
            (32 / 255.0 - 0.40821073) / 0.27577711,
            input.getFloat(2 * TinyClipImagePreprocessor.PIXEL_COUNT * Float.BYTES),
            1e-6
        );
        assertEquals(
            TinyClipImagePreprocessor.INPUT_BYTES,
            input.limit()
        );
    }
}
