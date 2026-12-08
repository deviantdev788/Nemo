# TinyCLIP FP32 LiteRT conversion POC

This isolated experiment tests the `wkcn/TinyCLIP-ViT-8M-16-Text-3M-YFCC15M`
checkpoint. It does not import, change, or integrate with Nemo's Android app.
It does not download weights: scripts only load a local model directory.

The POC first records reference outputs and token IDs from the Hugging Face
PyTorch model, then converts the image and text encoders separately. It does
not implement INT8 quantization and does not prove that the exports run on
Android. No conversion has been run as part of preparing these files.

## Files and local inputs

- `requirements.txt`: pinned Python dependencies for the initial Linux run.
- `cases.json`: test prompts, image IDs, expected retrieval ordering, and
  tokenizer edge cases.
- `common.py`: local-only checkpoint loading, processor helpers, and encoder
  wrappers.
- `reference.py`: reference inference and actual processor token-ID fixture.
- `export_tflite.py`: separate FP32 image/text LiteRT exports.
- `compare.py`: reloads the serialized LiteRT models in Python and reports
  tensor errors, vector cosine similarity, retrieval score errors, rankings,
  and model-file sizes.

Upload three legally usable images into `inputs/`:

1. `cat_1.jpg`: a clear cat image.
2. `cat_2.jpg`: another cat image, ideally a similar scene or subject.
3. `bicycle_1.jpg`: an image where a bicycle is prominent.

The expected retrieval labels in `cases.json` are illustrative. Change the
images or labels so the expected matches actually describe your local test
images. These checks report the PyTorch and LiteRT rankings separately; they
are not a model-quality benchmark.

## Google Colab / Linux cloud execution

Use a fresh Linux Colab runtime with Python 3.11. LiteRT Torch documents Linux
as its supported conversion environment. A GPU is optional for this small
reference run; conversion and parity must not rely on GPU-only code.

1. **Upload the conversion project.** Upload this whole `conversion/` folder
   (or a zip of it) and extract it in the Colab working directory. The working
   directory must contain `requirements.txt`, `cases.json`, and the four
   Python source files. Make it the notebook's working directory:

   ```python
   %cd /content/conversion
   ```
2. **Install the pinned environment** in a notebook cell:

   ```python
   %pip install -r requirements.txt
   ```

   Restart the Colab runtime if the install requests it. Keep the Colab Python
   version and installed package versions in the result notes.
3. **Manually obtain and upload the checkpoint.** On the model page's
   **Files and versions** tab, select the exact snapshot and copy its full
   commit SHA; do not use the moving `main` branch name. Download the files
   from that snapshot into a local `model/` directory. At minimum, include
   `model.safetensors`, `config.json`, `preprocessor_config.json`, and
   `tokenizer.json`; include the model card/license and any tokenizer or
   processor metadata files present in the snapshot. Do not enable a
   script-side `from_pretrained` network fetch.

   The `--model-revision` value is **metadata only**: the scripts do not verify
   that the uploaded files came from that commit. Before treating results as
   reproducible, generate a SHA-256 manifest from the downloaded snapshot
   before uploading it, upload the manifest beside `model/`, and verify it in
   Colab. On Windows, from the project directory, generate a manifest covering
   every file in `model/`:

   ```powershell
   $root = (Resolve-Path .\model).Path.TrimEnd('\')
   $manifestLines = Get-ChildItem .\model -File -Recurse -Force | ForEach-Object {
     $relativePath = $_.FullName.Substring($root.Length + 1).Replace('\', '/')
     $hash = (Get-FileHash $_.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
     "$hash  $relativePath"
   }
   $manifest = ($manifestLines -join "`n") + "`n"
   [System.IO.File]::WriteAllText(
     (Join-Path (Get-Location).Path 'model.SHA256SUMS'),
     $manifest,
     [System.Text.Encoding]::ASCII
   )
   ```

   Upload `model.SHA256SUMS` beside `model/`. In Colab, verify the files
   before running inference:

   ```bash
   (cd model && sha256sum -c ../model.SHA256SUMS)
   ```

   Generate the manifest from the selected snapshot itself, not from the
   already-uploaded copy. Record the selected commit SHA with the results; the
   manifest checks file integrity but does not independently prove which
   Hugging Face revision was selected.
4. **Upload the permitted test photos.** Create `inputs/` beside the scripts
   and upload the three files named above. Update `cases.json` if your filenames
   or expected matches differ.
5. **Generate the PyTorch reference and tokenizer fixtures.** Obtain the full
   commit SHA from the selected snapshot's **Files and versions** page as
   described above. Set it in the notebook cell; this records the revision as
   metadata and does not verify model-file provenance:

   ```bash
   %%bash
   cd /content/conversion
   MODEL_REVISION="replace-with-actual-commit-sha"
   python reference.py --model-dir model --cases cases.json --input-root . \
     --model-revision "$MODEL_REVISION"
   ```

   Check `artifacts/reference/reference_report.json` and
   `artifacts/reference/token_ids.json`. The latter contains IDs emitted by
   the loaded Hugging Face processor, its special-token metadata, the config's
   special-token values, fixed-length token IDs, attention masks, and token
   strings. Resolve any discrepancy from these observed outputs; do not
   hardcode IDs based on `config.json` or `tokenizer.json` alone.
6. **Convert the encoders independently to FP32 LiteRT:**

   ```python
   !python export_tflite.py --model-dir model \
     --reference artifacts/reference/reference.npz --encoder image
   !python export_tflite.py --model-dir model \
     --reference artifacts/reference/reference.npz --encoder text
   ```

   Run each tower as a separate attempt so a failure in one does not prevent
   testing the other. A conversion exception is a failed experiment to record,
   not evidence that the other encoder works.
7. **Compare the serialized LiteRT models against PyTorch.** Run each
   comparison independently so a missing or failed encoder does not block the
   other. Separate output directories preserve each report:

   ```python
   !python compare.py --encoder image --output-dir artifacts/litert/image_comparison
   !python compare.py --encoder text --output-dir artifacts/litert/text_comparison
   ```

   If both conversions succeed, you can also compare both encoders together:

   ```python
   !python compare.py --encoder both --output-dir artifacts/litert/both_comparison
   ```

   Each command still reads models from `artifacts/litert/`. The text-to-image
   retrieval comparison uses PyTorch reference embeddings for any unselected
   encoder, so it isolates the selected LiteRT encoder. The report's
   `top5_overlap` is a **count** of shared image IDs in the two top-five lists,
   not a percentage. Review each output directory's
   `comparison_report.json` and retain
   `artifacts/reference/token_ids.json`, `reference.npz`, and
   `artifacts/litert/litert_outputs.npz` as fixtures for a later Android POC.
   The scripts report measurements but intentionally set no pass threshold;
   decide acceptance criteria after observing the numerical behavior.

The model files and images are not part of this source folder. The `.gitignore`
excludes them and the generated `artifacts/` directory.

## What this experiment does and does not establish

Python reference tests establish whether the local Transformers checkpoint
loads without missing/unexpected weights, what token IDs its processor emits,
whether each wrapper preserves the projected 512-dimensional outputs, whether
the LiteRT Torch conversion/export/reload pipeline succeeds, and how closely
the serialized outputs and cosine rankings match PyTorch on these cases.

They do **not** establish Android LiteRT operator coverage, Java/Kotlin API
integration, device memory use, CPU latency, or offline device execution. Those
require a later Android test on representative physical devices.

## Conversion constraints and known risks

- LiteRT Torch's PyTorch converter is documented as Beta and requires a
  `torch.export`-compatible `nn.Module` with positional tensor arguments. The
  wrappers here expose fixed-shape image and text inputs and preserve the
  original projection layers.
- The CLIP graph contains transformer attention/matmul, embedding gathers,
  LayerNorm, GELU, reshapes, and projections. The project docs do not certify
  this TinyCLIP checkpoint or all of these paths. Either encoder can fail
  during `torch.export`, lowering, serialization, or LiteRT reload.
- Eager attention is selected to avoid relying on a fused attention backend.
  The text wrapper accepts int32 IDs and casts them to int64 for PyTorch
  embedding lookup; LiteRT conversion/reload must validate this path.
- Image inputs use the checkpoint's CLIP processor, which applies 224-pixel
  resize/crop and CLIP channel normalization. Tokenization uses the actual
  loaded processor with fixed 77-token padding/truncation.
- No ONNX fallback, custom tokenizer, Android module, quantization step, or
  model-weight download is included.

References:

- [TinyCLIP model card and checkpoint](https://huggingface.co/wkcn/TinyCLIP-ViT-8M-16-Text-3M-YFCC15M)
- [LiteRT Torch converter documentation](https://github.com/google-ai-edge/litert-torch/blob/main/docs/pytorch_converter/README.md)
- [LiteRT Torch repository](https://github.com/google-ai-edge/litert-torch)
