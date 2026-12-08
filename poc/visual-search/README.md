# Nemo Local Visual Search POC

This isolated Python experiment evaluates TinyCLIP:

`wkcn/TinyCLIP-ViT-8M-16-Text-3M-YFCC15M`

It uses separate 224 × 224 image and 77-token text encoders with 512-dimensional
projected embeddings. It does not import or modify Nemo application code, and
none of the scripts downloads model weights. Run reference inference, export,
comparison, and quantization in Google Colab/Linux only.

The optional downloadable model package must be **strictly below 30,000,000
bytes**. The size gate counts the two quantized models, tokenizer/preprocessing
assets, and copied license/metadata files. It does not include Android LiteRT
runtime dependencies or application code; those require a separate APK size
measurement.

## Files and inputs

- `reference.py` verifies the local checkpoint against Hugging Face Hub metadata,
  checks the processor's actual token IDs, and saves the PyTorch embeddings and
  inputs.
- `export_tflite.py` exports the image and text encoders separately and writes
  provenance sidecars bound to the exact reference and checkpoint files.
- `compare.py` reports per-vector cosine similarity, mean absolute error,
  maximum absolute error, and text-to-image ranking results.
- `quantize_tflite.py` checks the both-encoder FP32 parity report and artifact
  hashes before applying dynamic INT8-weight/FP32-activation quantization.
- `cases.json` defines the image categories, descriptions, and tokenizer probes.
- `requirements.txt` pins the direct dependencies and the critical LiteRT
  transitive packages.

Prepare three legally usable test photos named `cat_photo.jpg`,
`bicycle_photo.jpg`, and `landscape_photo.jpg`. Update `cases.json` if you use
different filenames or categories. The expected-category checks are a small
retrieval sanity check, not a model-quality benchmark.

## Colab environment and persistent storage

1. Upload this `poc/visual-search/` folder to the Colab runtime at
   `/content/poc/visual-search/`. Generated files, the model snapshot, test
   photos, and the dependency lock must be saved in Google Drive.
2. Mount Drive and create the project directories:

   ```python
   from google.colab import drive
   from pathlib import Path

   drive.mount("/content/drive")
   ROOT = Path("/content/drive/MyDrive/Nemo_AI/visual-search")
   for name in (
       "checkpoint",
       "inputs",
       "reference",
       "fp32",
       "comparisons/fp32",
       "quantized",
       "comparisons/int8",
       "environment",
   ):
       (ROOT / name).mkdir(parents=True, exist_ok=True)
   ```

   Every script that writes artifacts checks that Drive is mounted and that the
   output directory resolves under
   `/content/drive/MyDrive/Nemo_AI/visual-search/`. It refuses to overwrite
   existing files. Use a new versioned directory for a fresh run; do not delete
   earlier model or reference artifacts to make a run proceed.
3. Manually place the complete selected Hugging Face snapshot in
   `ROOT/checkpoint/` and the test photos in `ROOT/inputs/`. In the model page's
   **Files and versions / Commits** view, select the intended commit and copy
   its full 40-character commit SHA. Set that exact value below; branch names
   and tags are not accepted as pinned revisions.

   `reference.py` makes a metadata-only request to Hugging Face Hub, confirms
   the resolved commit SHA, and verifies each local snapshot file using the
   Hub's LFS SHA-256 or Git blob SHA-1 metadata. It fails closed if the local
   snapshot differs or the Hub metadata cannot establish provenance. This
   request does **not** download model weights; the weights must already be in
   Drive. The SHA-256 values for verified local files and the resolved revision
   are saved in `reference_report.json`.
4. The pinned stack is **not supported as a complete set on Python 3.13**:
   NumPy 1.26.4 only declares Python through 3.12, and Tokenizers 0.20.3 does
   not declare Python 3.13 support. Although some LiteRT and PyTorch releases
   do declare Python 3.13 support, that does not make this pinned stack
   compatible. The pinned native packages have compatible CPython 3.11
   distributions; the command below resolves the full transitive dependency set
   for Colab and preserves it as a hash-pinned lock on Drive. Dependency
   installation was not run while preparing this POC, so successful resolution
   and sync in Colab remain the first environment validation. Use CPython
   3.11.11 in an isolated environment:

   ```python
   %pip install uv
   !uv python install 3.11.11
   !uv venv --python 3.11.11 /content/nemo-visual-search-venv

   !uv pip compile \
     --python-version 3.11 \
     --generate-hashes \
     /content/poc/visual-search/requirements.txt \
     -o "{ROOT}/environment/requirements.lock"
   !uv pip sync \
     --python /content/nemo-visual-search-venv/bin/python \
     "{ROOT}/environment/requirements.lock"

   POC_PYTHON = "/content/nemo-visual-search-venv/bin/python"
   !{POC_PYTHON} -c "import sys; assert sys.version_info[:2] == (3, 11); print(sys.version)"
   ```

   Keep `requirements.lock` in Drive and reuse it for later runtime resets.
   Regenerate it only when intentionally updating the pinned requirements.
   This separates environment setup from Colab's preinstalled Python 3.13.

## Execution order

Set the pinned revision to the 40-character SHA copied from the Hugging Face
commit view:

```python
MODEL_REVISION = "replace-with-the-full-40-character-commit-sha"
```

### 1. Generate the PyTorch reference

```python
!{POC_PYTHON} /content/poc/visual-search/reference.py \
  --model-dir "{ROOT}/checkpoint" \
  --cases /content/poc/visual-search/cases.json \
  --input-dir "{ROOT}/inputs" \
  --output-dir "{ROOT}/reference" \
  --model-revision "{MODEL_REVISION}"
```

Review `reference_report.json` and `token_ids.json`. `reference.npz` contains
processor-produced pixels, token IDs, attention masks, and PyTorch image/text
embeddings. The token IDs are generated by the actual checkpoint processor;
BOS/EOS/PAD IDs are checked from that processor, not guessed or hardcoded.

### 2. Export both FP32 encoders separately

Either encoder can be exported independently. The reference report, pinned
revision, and complete snapshot hashes must match before export. Each model
receives a provenance sidecar.

```python
!{POC_PYTHON} /content/poc/visual-search/export_tflite.py \
  --model-dir "{ROOT}/checkpoint" \
  --reference "{ROOT}/reference/reference.npz" \
  --reference-report "{ROOT}/reference/reference_report.json" \
  --model-revision "{MODEL_REVISION}" \
  --output-dir "{ROOT}/fp32" --encoder image

!{POC_PYTHON} /content/poc/visual-search/export_tflite.py \
  --model-dir "{ROOT}/checkpoint" \
  --reference "{ROOT}/reference/reference.npz" \
  --reference-report "{ROOT}/reference/reference_report.json" \
  --model-revision "{MODEL_REVISION}" \
  --output-dir "{ROOT}/fp32" --encoder text
```

### 3. Compare both FP32 encoders and decide parity thresholds

Choose the acceptance thresholds before running this cell. They are experimental
criteria, not claimed conversion results. Quantization requires a **both
encoder** report with `parity_gate.status == "passed"`.

```python
min_cosine = float(input("Minimum per-vector cosine similarity: "))
max_mae = float(input("Maximum mean absolute error: "))
max_abs_error = float(input("Maximum absolute error: "))

!{POC_PYTHON} /content/poc/visual-search/compare.py \
  --reference "{ROOT}/reference/reference.npz" \
  --reference-report "{ROOT}/reference/reference_report.json" \
  --cases /content/poc/visual-search/cases.json \
  --models-dir "{ROOT}/fp32" \
  --output-dir "{ROOT}/comparisons/fp32" \
  --encoder both --precision fp32 \
  --min-cosine-similarity {min_cosine} \
  --max-mae {max_mae} \
  --max-absolute-error {max_abs_error}
```

`comparison_fp32_both.json` records SHA-256 hashes for the reference fixture
and both FP32 LiteRT models, plus the checkpoint ID and pinned revision. The
quantization script checks those hashes against the current files and checks
the export provenance sidecars, so an old report cannot authorize changed
artifacts.

### 4. Quantize only after FP32 parity passes

```python
!{POC_PYTHON} /content/poc/visual-search/quantize_tflite.py \
  --fp32-report "{ROOT}/comparisons/fp32/comparison_fp32_both.json" \
  --reference "{ROOT}/reference/reference.npz" \
  --reference-report "{ROOT}/reference/reference_report.json" \
  --models-dir "{ROOT}/fp32" \
  --model-dir "{ROOT}/checkpoint" \
  --output-dir "{ROOT}/quantized"
```

The quantized models are saved separately from the FP32 models. Inspect
`quantized_quantization_report.json` and confirm
`size_accounting.under_package_limit` is true. It reports separately:

- model payload bytes for the two `.tflite` files;
- tokenizer/preprocessing asset bytes;
- copied license/metadata bytes;
- complete downloadable package bytes against the strict limit.

The Android LiteRT runtime and app code are not included in that download
package and are reported as not measured. They require a separate Android/APK
size analysis. The quantization report records the requested per-encoder recipe and states
that `dynamic_wi8_afp32` requests INT8 weights with FP32 activations; it does
not claim a fully INT8 model. LiteRT Quantizer's result exposes the recipe but
not a stable report of the operators/weight tensors actually changed. A
successful export does not identify which graph operations were quantized;
inspect the resulting models with LiteRT Model Explorer before making that
claim.

### 5. Compare INT8 outputs with the original PyTorch reference

```python
!{POC_PYTHON} /content/poc/visual-search/compare.py \
  --reference "{ROOT}/reference/reference.npz" \
  --reference-report "{ROOT}/reference/reference_report.json" \
  --cases /content/poc/visual-search/cases.json \
  --models-dir "{ROOT}/quantized" \
  --fp32-models-dir "{ROOT}/fp32" \
  --output-dir "{ROOT}/comparisons/int8" \
  --quantization-report "{ROOT}/quantized_quantization_report.json" \
  --encoder both --precision int8
```

## Interpretation and limitations

- The reference and conversion scripts have not been run as part of preparing
  this POC. No conversion or quantization success is claimed.
- Numerical parity does not prove useful visual-search quality. Review
  retrieval rankings separately.
- Any exception during quantization will be surfaced. The selected recipe
  requests dynamic INT8 weights and FP32 activations; model-specific operator
  handling and Android device compatibility remain to be inspected and tested.
- The package-size gate counts all model and metadata assets copied by the
  script, but does not measure Android runtime dependencies or APK impact.
- No Android project, tokenizer implementation for Android, device benchmark,
  or application integration is included.
