from __future__ import annotations

import argparse
import json
import shutil
from pathlib import Path
from typing import Any

from litert_quantizer import quantizer, recipe

from reference import (
    MODEL_ID,
    ensure_new_output_files,
    sha256_file,
    snapshot_sha256_map,
    validate_drive_output_dir,
    verify_checkpoint_provenance,
)


PACKAGE_LIMIT_BYTES = 30_000_000
REQUIRED_ASSETS = (
    "config.json",
    "preprocessor_config.json",
    "tokenizer.json",
)
TOKENIZER_PREPROCESSING_ASSETS = (
    "config.json",
    "preprocessor_config.json",
    "processor_config.json",
    "tokenizer.json",
    "tokenizer_config.json",
    "special_tokens_map.json",
    "added_tokens.json",
    "vocab.json",
    "merges.txt",
)
LICENSE_METADATA_ASSETS = (
    "LICENSE",
    "LICENSE.txt",
    "LICENSE.md",
    "README.md",
)


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Quantize FP32 LiteRT encoders after a passed parity gate."
    )
    parser.add_argument("--fp32-report", type=Path, required=True)
    parser.add_argument("--reference", type=Path, required=True)
    parser.add_argument("--reference-report", type=Path, required=True)
    parser.add_argument("--models-dir", type=Path, required=True)
    parser.add_argument("--model-dir", type=Path, required=True)
    parser.add_argument(
        "--output-dir",
        type=Path,
        default=Path("/content/drive/MyDrive/Nemo_AI/visual-search/quantized"),
    )
    return parser.parse_args()


def load_and_validate_gate(
    report_path: Path,
    reference: Path,
    reference_report_path: Path,
    models_dir: Path,
) -> tuple[dict[str, Any], dict[str, str], str, dict[str, Any]]:
    if not report_path.is_file():
        raise FileNotFoundError(f"FP32 comparison report not found: {report_path}")
    if not reference.is_file():
        raise FileNotFoundError(f"Reference fixture not found: {reference}")
    if not reference_report_path.is_file():
        raise FileNotFoundError(f"Reference report not found: {reference_report_path}")
    with report_path.open("r", encoding="utf-8") as file:
        report = json.load(file)
    with reference_report_path.open("r", encoding="utf-8") as file:
        reference_report = json.load(file)

    if report.get("precision") != "fp32" or report.get("encoder") != "both":
        raise ValueError("Quantization requires a comparison report for both FP32 encoders.")
    if report.get("parity_gate", {}).get("status") != "passed":
        raise ValueError(
            "Quantization is blocked until compare.py records a passed FP32 parity gate."
        )
    if set(report["parity_gate"].get("evaluated_encoders", [])) != {"image", "text"}:
        raise ValueError("The FP32 parity gate must cover both image and text encoders.")
    if (
        reference_report.get("model_id") != MODEL_ID
        or not reference_report.get("checkpoint_provenance", {}).get("revision_verified")
        or reference_report.get("model_revision")
        != reference_report.get("checkpoint_provenance", {}).get("resolved_revision")
    ):
        raise ValueError("Reference report does not establish verified TinyCLIP provenance.")
    if report.get("checkpoint") != {
        "model_id": reference_report.get("model_id"),
        "revision": reference_report.get("model_revision"),
    }:
        raise ValueError("FP32 parity report was generated for a different checkpoint.")

    reference_hash = sha256_file(reference)
    if (
        reference_report.get("reference_sha256") != reference_hash
        or report.get("artifact_sha256", {}).get("reference.npz") != reference_hash
    ):
        raise ValueError("Reference fixture hash is missing, mismatched, or stale.")

    source_hashes: dict[str, str] = {}
    report_hashes = report.get("artifact_sha256", {})
    expected_snapshot = snapshot_sha256_map(
        reference_report.get("checkpoint_provenance", {})
    )
    for encoder in ("image", "text"):
        filename = f"{encoder}_encoder_fp32.tflite"
        model_path = models_dir / filename
        sidecar_path = models_dir / f"{encoder}_encoder_fp32.provenance.json"
        if not model_path.is_file():
            raise FileNotFoundError(f"Required FP32 LiteRT model not found: {model_path}")
        model_hash = sha256_file(model_path)
        if report_hashes.get(filename) != model_hash:
            raise ValueError(f"FP32 parity report hash does not match {filename}.")
        if not sidecar_path.is_file():
            raise FileNotFoundError(f"FP32 export provenance not found: {sidecar_path}")
        with sidecar_path.open("r", encoding="utf-8") as file:
            sidecar = json.load(file)
        if (
            sidecar.get("encoder") != encoder
            or sidecar.get("model_id") != MODEL_ID
            or sidecar.get("model_revision") != reference_report.get("model_revision")
            or sidecar.get("reference_sha256") != reference_hash
            or sidecar.get("model_sha256") != model_hash
            or sidecar.get("checkpoint_snapshot_sha256") != expected_snapshot
        ):
            raise ValueError(f"FP32 export provenance mismatch for {filename}.")
        source_hashes[encoder] = model_hash
    return report, source_hashes, reference_hash, reference_report


def quantize_model(source: Path, destination: Path) -> dict[str, Any]:
    quantizer_instance = quantizer.Quantizer(str(source))
    quantizer_instance.load_quantization_recipe(recipe.dynamic_wi8_afp32())
    result = quantizer_instance.quantize()
    result.export_model(str(destination))
    return json.loads(json.dumps(result.recipe))


def copy_new_file(source: Path, destination: Path) -> None:
    with source.open("rb") as source_file, destination.open("xb") as destination_file:
        shutil.copyfileobj(source_file, destination_file)


def main() -> None:
    args = parse_args()
    output_dir = validate_drive_output_dir(args.output_dir)
    report_dir = validate_drive_output_dir(output_dir.parent)
    report_path = report_dir / f"{output_dir.name}_quantization_report.json"
    if any(output_dir.iterdir()):
        raise FileExistsError(
            f"Package output directory must be empty; refusing to reuse stale files: "
            f"{output_dir}"
        )
    ensure_new_output_files([report_path])

    parity_report, source_hashes, reference_hash, reference_report = (
        load_and_validate_gate(
            args.fp32_report,
            args.reference,
            args.reference_report,
            args.models_dir,
        )
    )
    provenance = verify_checkpoint_provenance(
        args.model_dir,
        reference_report["model_revision"],
    )
    if snapshot_sha256_map(provenance) != snapshot_sha256_map(
        reference_report["checkpoint_provenance"]
    ):
        raise ValueError(
            "Quantization asset directory differs from the verified reference checkpoint."
        )

    for name in REQUIRED_ASSETS:
        if not (args.model_dir / name).is_file():
            raise FileNotFoundError(f"Required tokenizer/model asset not found: {args.model_dir / name}")

    image_source = args.models_dir / "image_encoder_fp32.tflite"
    text_source = args.models_dir / "text_encoder_fp32.tflite"
    image_output = output_dir / "image_encoder_int8.tflite"
    text_output = output_dir / "text_encoder_int8.tflite"
    requested_recipes = {
        "image": quantize_model(image_source, image_output),
        "text": quantize_model(text_source, text_output),
    }
    for path in (image_output, text_output):
        if not path.is_file() or path.stat().st_size == 0:
            raise RuntimeError(f"Quantizer did not produce a usable model file: {path}")

    copied_assets: dict[str, list[str]] = {
        "tokenizer_and_preprocessing": [],
        "license_and_metadata": [],
    }
    for name in TOKENIZER_PREPROCESSING_ASSETS:
        source = args.model_dir / name
        if source.is_file():
            copy_new_file(source, output_dir / name)
            copied_assets["tokenizer_and_preprocessing"].append(name)
    for name in LICENSE_METADATA_ASSETS:
        source = args.model_dir / name
        if source.is_file():
            copy_new_file(source, output_dir / name)
            copied_assets["license_and_metadata"].append(name)

    model_payload = {
        image_output.name: image_output.stat().st_size,
        text_output.name: text_output.stat().st_size,
    }
    tokenizer_asset_sizes = {
        name: (output_dir / name).stat().st_size
        for name in copied_assets["tokenizer_and_preprocessing"]
    }
    license_asset_sizes = {
        name: (output_dir / name).stat().st_size
        for name in copied_assets["license_and_metadata"]
    }
    model_payload_bytes = sum(model_payload.values())
    tokenizer_preprocessing_bytes = sum(tokenizer_asset_sizes.values())
    license_metadata_bytes = sum(license_asset_sizes.values())
    package_bytes = (
        model_payload_bytes + tokenizer_preprocessing_bytes + license_metadata_bytes
    )
    quantized_models = {
        "image": {
            "file": image_output.name,
            "sha256": sha256_file(image_output),
            "size_bytes": image_output.stat().st_size,
        },
        "text": {
            "file": text_output.name,
            "sha256": sha256_file(text_output),
            "size_bytes": text_output.stat().st_size,
        },
    }
    report = {
        "model_id": MODEL_ID,
        "model_revision": reference_report["model_revision"],
        "reference_sha256": reference_hash,
        "fp32_parity_report": str(args.fp32_report),
        "fp32_parity_report_sha256": sha256_file(args.fp32_report),
        "fp32_parity_report_gate": parity_report["parity_gate"],
        "source_fp32_models_dir": str(args.models_dir),
        "source_fp32_model_sha256": source_hashes,
        "source_fp32_models": {
            encoder: {
                "file": f"{encoder}_encoder_fp32.tflite",
                "sha256": source_hashes[encoder],
                "size_bytes": (args.models_dir / f"{encoder}_encoder_fp32.tflite").stat().st_size,
            }
            for encoder in ("image", "text")
        },
        "quantized_models": quantized_models,
        "quantization_configuration": {
            "recipe": "dynamic_wi8_afp32",
            "weight_precision_requested": "int8",
            "activation_precision": "float32",
            "fully_int8": False,
            "per_encoder_requested_recipe": requested_recipes,
        },
        "quantization_inspection": {
            "status": "recipe-exposed; applied-op-details-not-exposed",
            "requested_recipe_by_encoder": requested_recipes,
            "quantized_operator_details": None,
            "quantized_weight_tensor_details": None,
            "note": (
                "QuantizationResult exposes the recipe requested for each encoder, "
                "but this Python API path does not expose a stable report of the "
                "operations or weight tensors actually changed in the output model. "
                "Successful export confirms the graph was accepted by this invocation; "
                "it does not prove every operation or weight was quantized. Inspect the "
                "resulting FlatBuffers with LiteRT Model Explorer before making that claim."
            ),
        },
        "size_accounting": {
            "model_payload_bytes": model_payload_bytes,
            "model_payload_files": model_payload,
            "tokenizer_preprocessing_asset_bytes": tokenizer_preprocessing_bytes,
            "tokenizer_preprocessing_asset_files": tokenizer_asset_sizes,
            "license_and_metadata_bytes": license_metadata_bytes,
            "license_and_metadata_files": license_asset_sizes,
            "complete_downloadable_asset_package_bytes": package_bytes,
            "package_limit_bytes": PACKAGE_LIMIT_BYTES,
            "under_package_limit": package_bytes < PACKAGE_LIMIT_BYTES,
            "android_runtime_dependencies": {
                "included_in_downloadable_asset_package": False,
                "size_bytes": None,
                "status": "not measured; requires separate Android dependency/APK analysis",
            },
        },
        "copied_assets": copied_assets,
        "package_directory": str(output_dir),
    }
    with report_path.open("x", encoding="utf-8") as file:
        json.dump(report, file, ensure_ascii=False, indent=2)
    print(json.dumps(report, ensure_ascii=False, indent=2))
    if package_bytes >= PACKAGE_LIMIT_BYTES:
        raise RuntimeError(
            f"Complete downloadable asset package is {package_bytes} bytes; it must "
            f"be below {PACKAGE_LIMIT_BYTES} bytes. See {report_path}."
        )


if __name__ == "__main__":
    main()
