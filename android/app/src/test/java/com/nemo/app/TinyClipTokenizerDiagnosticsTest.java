package com.nemo.app;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertThrows;

import org.junit.Test;

public class TinyClipTokenizerDiagnosticsTest {

    @Test
    public void makeClipInputs_padsIdsWithEosAndMasksWithZero() {
        int[][] inputs = TinyClipTokenizerDiagnostics.makeClipInputs(
            new long[] {49406, 123, 49407},
            new long[] {1, 1, 1});

        assertEquals(77, inputs[0].length);
        assertEquals(77, inputs[1].length);
        assertArrayEquals(
            new int[] {49406, 123, 49407, 49407},
            new int[] {inputs[0][0], inputs[0][1], inputs[0][2], inputs[0][3]});
        assertEquals(0, inputs[1][3]);
        assertEquals(1, inputs[1][2]);
    }

    @Test
    public void makeClipInputsTruncatesLongSequencesWithoutArrayTypeMismatch() {
        long[] ids = new long[80];
        long[] mask = new long[80];
        ids[0] = 49406;
        for (int i = 1; i < ids.length - 1; i++) {
            ids[i] = 1000 + i;
        }
        ids[ids.length - 1] = 49407;
        java.util.Arrays.fill(mask, 1);

        int[][] inputs = TinyClipTokenizerDiagnostics.makeClipInputs(ids, mask);

        assertEquals(77, inputs[0].length);
        assertEquals(77, inputs[1].length);
        assertEquals(49406, inputs[0][0]);
        assertEquals(1075, inputs[0][75]);
        assertEquals(49407, inputs[0][76]);
        assertEquals(1, inputs[1][76]);
    }

    @Test
    public void makeClipInputsRejectsValuesOutsideIntRange() {
        assertThrows(IllegalStateException.class, () ->
            TinyClipTokenizerDiagnostics.makeClipInputs(
                new long[] {49406, (long) Integer.MAX_VALUE + 1, 49407},
                new long[] {1, 1, 1}));
    }

    @Test
    public void makeClipInputsRejectsNonBinaryAttentionMasks() {
        assertThrows(IllegalStateException.class, () ->
            TinyClipTokenizerDiagnostics.makeClipInputs(
                new long[] {49406, 123, 49407},
                new long[] {1, 2, 1}));
    }
}
