package com.nemo.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertThrows;

import org.junit.Test;

public class TinyClipEngineTest {

    @Test
    public void normalizeEmbeddingProducesUnitLengthVector() {
        float[] raw = new float[512];
        raw[0] = 3;
        raw[1] = 4;

        TinyClipEngine.NormalizedEmbedding normalized =
            TinyClipEngine.normalizeEmbedding(raw);

        assertEquals(5.0, normalized.rawNorm, 1e-6);
        assertEquals(0.6, normalized.values[0], 1e-6);
        assertEquals(0.8, normalized.values[1], 1e-6);
        assertEquals(1.0, normalized.normalizedNorm, 1e-6);
    }

    @Test
    public void normalizeEmbeddingRejectsZeroNorm() {
        assertThrows(IllegalStateException.class, () ->
            TinyClipEngine.normalizeEmbedding(new float[512]));
    }

    @Test
    public void normalizeEmbeddingRejectsNonFiniteValues() {
        float[] raw = new float[512];
        raw[7] = Float.NaN;

        assertThrows(IllegalStateException.class, () ->
            TinyClipEngine.normalizeEmbedding(raw));

        raw[7] = Float.POSITIVE_INFINITY;
        assertThrows(IllegalStateException.class, () ->
            TinyClipEngine.normalizeEmbedding(raw));
    }

    @Test
    public void normalizeEmbeddingRejectsUnexpectedDimensions() {
        assertThrows(IllegalArgumentException.class, () ->
            TinyClipEngine.normalizeEmbedding(new float[511]));
    }
}
