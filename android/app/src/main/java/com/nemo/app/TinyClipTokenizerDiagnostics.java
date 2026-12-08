package com.nemo.app;

import android.content.res.AssetManager;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;

import ai.djl.huggingface.tokenizers.Encoding;
import ai.djl.huggingface.tokenizers.HuggingFaceTokenizer;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.Map;

final class TinyClipTokenizerDiagnostics {
    private static final String TOKENIZER_ASSET = "models/tokenizer.json";
    private static final String FIXTURE_ASSET = "models/tokenizer_test_fixtures.json";
    private static final String MODEL_ID = "wkcn/TinyCLIP-ViT-8M-16-Text-3M-YFCC15M";
    private static final String MODEL_REVISION = "a2a8c6eaa2549ad66eb7c31b85022bf58273a26c";
    private static final String TOKENIZER_SHA256 =
        "b556ac8c99757ffb677208af34bc8c6721572114111a6e0aaf5fa69ff0b8d842";
    private static final int SEQUENCE_LENGTH = 77;
    private static final int BOS_ID = 49406;
    private static final int EOS_ID = 49407;

    private TinyClipTokenizerDiagnostics() {}

    static JSObject run(AssetManager assets) throws Exception {
        System.setProperty("OPT_OUT_TRACKING", "true");
        String actualTokenizerHash = sha256Asset(assets, TOKENIZER_ASSET);
        if (!TOKENIZER_SHA256.equals(actualTokenizerHash)) {
            throw new IllegalStateException(
                "Pinned tokenizer.json SHA-256 mismatch: " + actualTokenizerHash);
        }

        JSONObject fixture = new JSONObject(readAsset(assets, FIXTURE_ASSET));
        if (!MODEL_ID.equals(fixture.optString("model_id"))
            || !MODEL_REVISION.equals(fixture.optString("model_revision"))
            || !TOKENIZER_SHA256.equals(fixture.optString("tokenizer_sha256"))) {
            throw new IllegalStateException(
                "Tokenizer fixture provenance does not match the pinned tokenizer asset.");
        }

        JSONObject specialTokens = fixture.getJSONObject("special_tokens");
        if (specialTokens.getInt("bos") != BOS_ID
            || specialTokens.getInt("eos") != EOS_ID
            || specialTokens.getInt("pad") != EOS_ID) {
            throw new IllegalStateException("Tokenizer fixture has unexpected special-token IDs.");
        }

        JSONArray expectedSequences = fixture.getJSONArray("sequences");
        if (expectedSequences.length() == 0) {
            throw new IllegalStateException("Tokenizer fixture contains no test sequences.");
        }

        JSArray results = new JSArray();
        boolean allPassed = true;
        try (TokenizerSession tokenizer = createTokenizer(assets, actualTokenizerHash)) {
            for (int i = 0; i < expectedSequences.length(); i++) {
                JSONObject expected = expectedSequences.getJSONObject(i);
                String text = expected.getString("text");
                int[][] actual = tokenizer.encode(text);
                int[] expectedIds = readIntArray(expected.getJSONArray("input_ids"));
                int[] expectedMask = readIntArray(expected.getJSONArray("attention_mask"));

                if (expectedIds.length != SEQUENCE_LENGTH
                    || expectedMask.length != SEQUENCE_LENGTH) {
                    throw new IllegalStateException(
                        "Fixture sequence " + i + " does not contain exactly 77 values.");
                }

                JSObject caseResult = new JSObject();
                caseResult.put("text", text);
                caseResult.put("passed",
                    Arrays.equals(actual[0], expectedIds)
                        && Arrays.equals(actual[1], expectedMask));
                caseResult.put("activeLength", countOnes(actual[1]));
                caseResult.put("sequenceLength", SEQUENCE_LENGTH);

                int mismatchCount = 0;
                JSObject firstMismatch = null;
                for (int position = 0; position < SEQUENCE_LENGTH; position++) {
                    if (actual[0][position] != expectedIds[position]
                        || actual[1][position] != expectedMask[position]) {
                        mismatchCount++;
                        if (firstMismatch == null) {
                            firstMismatch = new JSObject();
                            firstMismatch.put("index", position);
                            firstMismatch.put("expectedId", expectedIds[position]);
                            firstMismatch.put("actualId", actual[0][position]);
                            firstMismatch.put("expectedMask", expectedMask[position]);
                            firstMismatch.put("actualMask", actual[1][position]);
                        }
                    }
                }
                caseResult.put("mismatchCount", mismatchCount);
                if (firstMismatch != null) {
                    caseResult.put("firstMismatch", firstMismatch);
                }
                allPassed &= mismatchCount == 0;
                results.put(caseResult);
            }
        }

        JSObject result = new JSObject();
        result.put("passed", allPassed);
        result.put("modelId", MODEL_ID);
        result.put("modelRevision", MODEL_REVISION);
        result.put("tokenizerSha256", actualTokenizerHash);
        result.put("fixtureGenerator", fixture.getJSONObject("generated_by").toString());
        result.put("sequenceLength", SEQUENCE_LENGTH);
        result.put("caseCount", results.length());
        result.put("cases", results);
        return result;
    }

    static TokenizerSession openTokenizer(AssetManager assets) throws Exception {
        System.setProperty("OPT_OUT_TRACKING", "true");
        String actualTokenizerHash = sha256Asset(assets, TOKENIZER_ASSET);
        if (!TOKENIZER_SHA256.equals(actualTokenizerHash)) {
            throw new IllegalStateException(
                "Pinned tokenizer.json SHA-256 mismatch: " + actualTokenizerHash);
        }
        return createTokenizer(assets, actualTokenizerHash);
    }

    private static TokenizerSession createTokenizer(
        AssetManager assets,
        String tokenizerHash
    ) throws Exception {
        Map<String, String> options = new java.util.HashMap<>();
        options.put("addSpecialTokens", "true");
        options.put("modelMaxLength", "512");

        InputStream tokenizerStream = assets.open(TOKENIZER_ASSET);
        try {
            HuggingFaceTokenizer tokenizer =
                HuggingFaceTokenizer.newInstance(tokenizerStream, options);
            return new TokenizerSession(tokenizerStream, tokenizer, tokenizerHash);
        } catch (Exception error) {
            closeAfterInitializationFailure(tokenizerStream, error);
            throw error;
        } catch (UnsatisfiedLinkError error) {
            closeAfterInitializationFailure(tokenizerStream, error);
            throw error;
        }
    }

    private static void closeAfterInitializationFailure(
        InputStream tokenizerStream,
        Throwable originalError
    ) {
        try {
            tokenizerStream.close();
        } catch (IOException closeError) {
            originalError.addSuppressed(closeError);
        }
    }

    static final class TokenizerSession implements AutoCloseable {
        private final InputStream tokenizerStream;
        private final HuggingFaceTokenizer tokenizer;
        private final String tokenizerHash;

        private TokenizerSession(
            InputStream tokenizerStream,
            HuggingFaceTokenizer tokenizer,
            String tokenizerHash
        ) {
            this.tokenizerStream = tokenizerStream;
            this.tokenizer = tokenizer;
            this.tokenizerHash = tokenizerHash;
        }

        int[][] encode(String text) {
            if (text == null) {
                throw new IllegalArgumentException("Text query cannot be null.");
            }
            Encoding encoded = tokenizer.encode(text, true, false);
            return makeClipInputs(encoded.getIds(), encoded.getAttentionMask());
        }

        String tokenizerHash() {
            return tokenizerHash;
        }

        @Override
        public void close() throws Exception {
            try {
                tokenizer.close();
            } finally {
                tokenizerStream.close();
            }
        }
    }

    static int[][] makeClipInputs(long[] rawIds, long[] rawMask) {
        if (rawIds.length != rawMask.length || rawIds.length < 2) {
            throw new IllegalStateException("Tokenizer returned inconsistent IDs and mask.");
        }
        if (rawIds[0] != BOS_ID || rawIds[rawIds.length - 1] != EOS_ID) {
            throw new IllegalStateException("Tokenizer output is missing TinyCLIP BOS/EOS tokens.");
        }
        for (int i = 0; i < rawIds.length; i++) {
            checkedInt(rawIds[i], "token ID");
            if (checkedInt(rawMask[i], "attention mask") != 1) {
                throw new IllegalStateException(
                    "Unpadded tokenizer output unexpectedly contains masked tokens.");
            }
        }

        int[] ids = new int[SEQUENCE_LENGTH];
        int[] mask = new int[SEQUENCE_LENGTH];
        Arrays.fill(ids, EOS_ID);

        int activeLength = Math.min(rawIds.length, SEQUENCE_LENGTH);
        for (int i = 0; i < activeLength; i++) {
            ids[i] = checkedInt(rawIds[i], "token ID");
            mask[i] = checkedInt(rawMask[i], "attention mask");
        }
        if (rawIds.length > SEQUENCE_LENGTH) {
            ids[SEQUENCE_LENGTH - 1] = EOS_ID;
        }

        if (activeLength < 2 || ids[0] != BOS_ID || ids[activeLength - 1] != EOS_ID) {
            throw new IllegalStateException("Fixed-length output lost its BOS/EOS tokens.");
        }
        return new int[][] {ids, mask};
    }

    private static int checkedInt(long value, String valueName) {
        if (value < Integer.MIN_VALUE || value > Integer.MAX_VALUE) {
            throw new IllegalStateException(
                "Tokenizer " + valueName + " is outside the supported integer range: " + value);
        }
        return (int) value;
    }

    private static int[] readIntArray(JSONArray values) throws Exception {
        int[] result = new int[values.length()];
        for (int i = 0; i < values.length(); i++) {
            result[i] = values.getInt(i);
        }
        return result;
    }

    private static int countOnes(int[] values) {
        int count = 0;
        for (int value : values) {
            if (value == 1) {
                count++;
            }
        }
        return count;
    }

    private static String readAsset(AssetManager assets, String path) throws IOException {
        try (InputStream input = assets.open(path);
             ByteArrayOutputStream output = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[8192];
            int count;
            while ((count = input.read(buffer)) != -1) {
                output.write(buffer, 0, count);
            }
            return new String(output.toByteArray(), StandardCharsets.UTF_8);
        }
    }

    private static String sha256Asset(AssetManager assets, String path) throws Exception {
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        try (InputStream input = assets.open(path)) {
            byte[] buffer = new byte[8192];
            int count;
            while ((count = input.read(buffer)) != -1) {
                digest.update(buffer, 0, count);
            }
        }

        StringBuilder hex = new StringBuilder(64);
        for (byte value : digest.digest()) {
            hex.append(String.format("%02x", value & 0xff));
        }
        return hex.toString();
    }
}
