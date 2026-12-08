from __future__ import annotations

import argparse
import json
from pathlib import Path
from typing import Any

import litert_torch
import numpy as np
import torch

from reference import (
    EMBEDDING_DIMENSION,
    MODEL_ID,
    TEXT_LENGTH,
    ensure_new_output_files,
    sha256_file,
    snapshot_sha256_map,
    validate_drive_output_dir,
)


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Compare LiteRT encoder vectors with the PyTorch reference."
    )
    parser.add_argument("--reference", type=Path, required=True)
    parser.add_argument("--reference-report", type=Path, required=True)
    parser.add_argument(
        "--cases",
        type=Path,
        default=Path(__file__).with_name("cases.json"),
    )
    parser.add_argument("--models-dir", type=Path, required=True)
    parser.add_argument(
        "--fp32-models-dir",
        type=Path,
        help="FP32 model directory; required for INT8 source-artifact verification.",
    )
    parser.add_argument(
        "--output-dir",
        type=Path,
        default=Path("/content/drive/MyDrive/Nemo_AI/visual-search/comparisons"),
    )
    parser.add_argument("--encoder", choices=("image", "text", "both"), default="both")
    parser.add_argument("--precision", choices=("fp32", "int8"), default="fp32")
    parser.add_argument("--quantization-report", type=Path)
    parser.add_argument("--min-cosine-similarity", type=float)
    parser.add_argument("--max-mae", type=float)
    parser.add_argument("--max-absolute-error", type=float)
    return parser.parse_args()


def validate_embedding_matrix(name: str, values: np.ndarray) -> None:
    if values.ndim != 2 or values.shape[0] == 0 or values.shape[1] == 0:
        raise ValueError(f"{name} must be a non-empty 2-D embedding matrix.")
    if not np.isfinite(values).all():
        raise ValueError(f"{name} contains NaN or infinity.")
    norms = np.linalg.norm(values, axis=1)
    if not np.isfinite(norms).all():
        raise ValueError(f"{name} contains a non-finite embedding norm.")
    if np.any(norms == 0):
        raise ValueError(f"{name} contains a zero-norm embedding.")


def vector_metrics(reference: np.ndarray, actual: np.ndarray) -> dict[str, Any]:
    if reference.shape != actual.shape:
        raise ValueError(
            f"Embedding shape mismatch: reference={reference.shape}, "
            f"LiteRT={actual.shape}"
        )
    validate_embedding_matrix("Reference encoder output", reference)
    validate_embedding_matrix("LiteRT encoder output", actual)

    difference = actual - reference
    if not np.isfinite(difference).all():
        raise ValueError("Encoder comparison produced non-finite numeric errors.")
    reference_norms = np.linalg.norm(reference, axis=1)
    actual_norms = np.linalg.norm(actual, axis=1)
    cosine = np.sum(reference * actual, axis=1) / (reference_norms * actual_norms)
    if not np.isfinite(cosine).all():
        raise ValueError("Encoder comparison produced non-finite cosine similarities.")
    mae = float(np.mean(np.abs(difference)))
    max_error = float(np.max(np.abs(difference)))
    if not np.isfinite(mae) or not np.isfinite(max_error):
        raise ValueError("Encoder comparison produced non-finite numeric errors.")
    return {
        "shape": list(reference.shape),
        "cosine_similarity_min": float(np.min(cosine)),
        "cosine_similarity_mean": float(np.mean(cosine)),
        "mean_absolute_error": mae,
        "max_absolute_error": max_error,
        "per_vector_cosine_similarity": cosine.tolist(),
    }


def cosine_scores(left: np.ndarray, right: np.ndarray) -> np.ndarray:
    validate_embedding_matrix("Left retrieval embeddings", left)
    validate_embedding_matrix("Right retrieval embeddings", right)
    left_norms = np.linalg.norm(left, axis=1, keepdims=True)
    right_norms = np.linalg.norm(right, axis=1, keepdims=True)
    scores = (left / left_norms) @ (right / right_norms).T
    if not np.isfinite(scores).all():
        raise ValueError("Retrieval produced non-finite cosine similarity scores.")
    return scores


def to_numpy(value: Any) -> np.ndarray:
    if isinstance(value, torch.Tensor):
        return value.detach().cpu().numpy()
    return np.asarray(value)


def validate_reference_report(
    reference: Path,
    reference_report_path: Path,
) -> tuple[dict[str, Any], str]:
    if not reference.is_file():
        raise FileNotFoundError(f"Reference fixture not found: {reference}")
    if not reference_report_path.is_file():
        raise FileNotFoundError(f"Reference report not found: {reference_report_path}")
    with reference_report_path.open("r", encoding="utf-8") as file:
        reference_report = json.load(file)
    reference_hash = sha256_file(reference)
    if reference_report.get("reference_sha256") != reference_hash:
        raise ValueError("Reference report hash does not match the supplied reference.npz.")
    provenance = reference_report.get("checkpoint_provenance", {})
    if (
        reference_report.get("model_id") != MODEL_ID
        or not provenance.get("revision_verified")
        or provenance.get("resolved_revision") != reference_report.get("model_revision")
    ):
        raise ValueError("Reference report does not establish verified TinyCLIP provenance.")
    return reference_report, reference_hash


def validate_export_provenance(
    encoder: str,
    model_path: Path,
    models_dir: Path,
    reference_report: dict[str, Any],
    reference_hash: str,
) -> str:
    provenance_path = models_dir / f"{encoder}_encoder_fp32.provenance.json"
    if not provenance_path.is_file():
        raise FileNotFoundError(
            f"FP32 export provenance sidecar not found: {provenance_path}"
        )
    with provenance_path.open("r", encoding="utf-8") as file:
        provenance = json.load(file)
    model_hash = sha256_file(model_path)
    expected_snapshot = snapshot_sha256_map(
        reference_report.get("checkpoint_provenance", {})
    )
    if (
        provenance.get("encoder") != encoder
        or provenance.get("model_id") != MODEL_ID
        or provenance.get("model_revision") != reference_report.get("model_revision")
        or provenance.get("reference_sha256") != reference_hash
        or provenance.get("model_sha256") != model_hash
        or provenance.get("checkpoint_snapshot_sha256") != expected_snapshot
    ):
        raise ValueError(
            f"{encoder} FP32 model provenance does not match the reference artifacts."
        )
    return model_hash


def validate_quantization_report(
    report_path: Path,
    reference_report: dict[str, Any],
    reference_hash: str,
    models_dir: Path,
    fp32_models_dir: Path | None,
    encoder: str,
) -> tuple[dict[str, Any], dict[str, str]]:
    if not report_path.is_file():
        raise FileNotFoundError(f"Quantization report not found: {report_path}")
    with report_path.open("r", encoding="utf-8") as file:
        report = json.load(file)
    quantized_hashes: dict[str, str] = {}
    quantized_models = report.get("quantized_models", {})
    for selected_encoder in (("image", "text") if encoder == "both" else (encoder,)):
        entry = quantized_models.get(selected_encoder, {})
        model_path = models_dir / f"{selected_encoder}_encoder_int8.tflite"
        if not model_path.is_file():
            raise FileNotFoundError(f"Required LiteRT model not found: {model_path}")
        model_hash = sha256_file(model_path)
        if entry.get("sha256") != model_hash:
            raise ValueError(
                f"Quantization report hash does not match {model_path.name}."
            )
        quantized_hashes[selected_encoder] = model_hash

    if (
        report.get("model_id") != MODEL_ID
        or report.get("model_revision") != reference_report.get("model_revision")
        or report.get("reference_sha256") != reference_hash
        or report.get("size_accounting", {}).get("under_package_limit") is not True
    ):
        raise ValueError(
            "Quantization report does not match the verified reference checkpoint."
        )
    source_hashes = report.get("source_fp32_model_sha256")
    if (
        not isinstance(source_hashes, dict)
        or set(source_hashes) != {"image", "text"}
        or any(
            not isinstance(digest, str)
            or len(digest) != 64
            or any(character not in "0123456789abcdef" for character in digest.lower())
            for digest in source_hashes.values()
        )
    ):
        raise ValueError("Quantization report is missing valid FP32 model hashes.")
    if fp32_models_dir is None:
        raise ValueError(
            "--fp32-models-dir is required to verify source FP32 artifacts "
            "during INT8 comparison."
        )
    source_models_dir = report.get("source_fp32_models_dir")
    if source_models_dir and source_models_dir != str(fp32_models_dir):
        raise ValueError(
            "Quantization report source FP32 directory does not match "
            "--fp32-models-dir."
        )
    if not source_models_dir:
        raise ValueError(
            "Quantization report is missing its source FP32 models directory."
        )
    if not fp32_models_dir.is_dir():
        raise FileNotFoundError(
            f"Source FP32 model directory not found: {fp32_models_dir}"
        )
    selected_encoders = ("image", "text") if encoder == "both" else (encoder,)
    for selected_encoder in selected_encoders:
        source_path = fp32_models_dir / f"{selected_encoder}_encoder_fp32.tflite"
        if not source_path.is_file():
            raise FileNotFoundError(
                f"Required source FP32 model not found: {source_path}"
            )
        actual_hash = sha256_file(source_path)
        if actual_hash != source_hashes[selected_encoder]:
            raise ValueError(
                f"Source FP32 hash mismatch for {source_path.name}: "
                "the quantization report references altered or stale artifacts."
            )
        report_entry = report.get("source_fp32_models", {}).get(selected_encoder, {})
        if report_entry.get("sha256") != actual_hash:
            raise ValueError(
                f"Source FP32 report entry mismatch for {source_path.name}."
            )
    return report, quantized_hashes


def load_outputs(
    args: argparse.Namespace,
    pixel_values: np.ndarray,
    input_ids: np.ndarray,
    attention_mask: np.ndarray,
) -> tuple[np.ndarray | None, np.ndarray | None, dict[str, str]]:
    image_outputs: np.ndarray | None = None
    text_outputs: np.ndarray | None = None
    model_hashes: dict[str, str] = {}
    suffix = "fp32" if args.precision == "fp32" else "int8"

    with torch.inference_mode():
        if args.encoder in ("image", "both"):
            path = args.models_dir / f"image_encoder_{suffix}.tflite"
            if not path.is_file():
                raise FileNotFoundError(f"Required LiteRT image model not found: {path}")
            if args.precision == "fp32":
                model_hashes["image"] = validate_export_provenance(
                    "image",
                    path,
                    args.models_dir,
                    args.reference_report_data,
                    args.reference_hash,
                )
            else:
                model_hashes["image"] = sha256_file(path)
            model = litert_torch.load(str(path))
            vectors = []
            for pixels in pixel_values:
                output = model(
                    torch.from_numpy(pixels[None, ...]).to(dtype=torch.float32)
                )
                vectors.append(to_numpy(output).reshape(-1))
            image_outputs = np.stack(vectors).astype(np.float32)

        if args.encoder in ("text", "both"):
            path = args.models_dir / f"text_encoder_{suffix}.tflite"
            if not path.is_file():
                raise FileNotFoundError(f"Required LiteRT text model not found: {path}")
            if args.precision == "fp32":
                model_hashes["text"] = validate_export_provenance(
                    "text",
                    path,
                    args.models_dir,
                    args.reference_report_data,
                    args.reference_hash,
                )
            else:
                model_hashes["text"] = sha256_file(path)
            model = litert_torch.load(str(path))
            vectors = []
            for ids, mask in zip(input_ids, attention_mask):
                output = model(
                    torch.from_numpy(ids[None, ...]).to(dtype=torch.int32),
                    torch.from_numpy(mask[None, ...]).to(dtype=torch.int32),
                )
                vectors.append(to_numpy(output).reshape(-1))
            text_outputs = np.stack(vectors).astype(np.float32)
    return image_outputs, text_outputs, model_hashes


def main() -> None:
    args = parse_args()
    thresholds = (
        args.min_cosine_similarity,
        args.max_mae,
        args.max_absolute_error,
    )
    supplied_thresholds = [value is not None for value in thresholds]
    if any(supplied_thresholds) and not all(supplied_thresholds):
        raise ValueError("Supply all three FP32 parity thresholds or none.")
    if args.precision != "fp32" and any(supplied_thresholds):
        raise ValueError("Parity thresholds are only used to gate FP32 conversion.")
    if args.min_cosine_similarity is not None and not (
        -1.0 <= args.min_cosine_similarity <= 1.0
    ):
        raise ValueError("--min-cosine-similarity must be between -1 and 1.")
    if any(value is not None and value < 0 for value in thresholds[1:]):
        raise ValueError("Error thresholds must be non-negative.")
    if args.precision == "int8" and args.quantization_report is None:
        raise ValueError("--quantization-report is required when comparing INT8 models.")
    if args.precision == "int8" and args.fp32_models_dir is None:
        raise ValueError("--fp32-models-dir is required when comparing INT8 models.")

    reference_report, reference_hash = validate_reference_report(
        args.reference, args.reference_report
    )
    output_dir = validate_drive_output_dir(args.output_dir)
    report_path = output_dir / f"comparison_{args.precision}_{args.encoder}.json"
    fixture_path = output_dir / f"litert_outputs_{args.precision}_{args.encoder}.npz"
    ensure_new_output_files([report_path, fixture_path])

    with np.load(args.reference, allow_pickle=False) as fixture:
        image_ids = fixture["image_ids"].tolist()
        image_categories = fixture["image_categories"].tolist()
        prompts = fixture["prompt_texts"].tolist()
        reference_images = fixture["image_embeddings"].astype(np.float32)
        reference_texts = fixture["text_embeddings"].astype(np.float32)
        pixel_values = fixture["pixel_values"].astype(np.float32)
        input_ids = fixture["input_ids"].astype(np.int32)
        attention_mask = fixture["attention_mask"].astype(np.int32)

    validate_embedding_matrix("Reference image embeddings", reference_images)
    validate_embedding_matrix("Reference text embeddings", reference_texts)
    if (
        reference_images.shape[1] != EMBEDDING_DIMENSION
        or reference_texts.shape[1] != EMBEDDING_DIMENSION
    ):
        raise ValueError(
            f"Reference embeddings must be {EMBEDDING_DIMENSION}-dimensional."
        )
    if reference_images.shape[0] != len(image_ids):
        raise ValueError("Reference image IDs and image embeddings have different lengths.")
    if reference_texts.shape[0] != len(prompts):
        raise ValueError("Reference prompts and text embeddings have different lengths.")
    if (
        input_ids.ndim != 2
        or input_ids.shape[1] != TEXT_LENGTH
        or attention_mask.shape != input_ids.shape
        or input_ids.shape[0] != len(prompts)
    ):
        raise ValueError("Reference token IDs and attention masks have invalid shapes.")

    args.reference_report_data = reference_report
    args.reference_hash = reference_hash
    quantization_report: dict[str, Any] | None = None
    expected_quantized_hashes: dict[str, str] | None = None
    if args.precision == "int8":
        quantization_report, expected_quantized_hashes = validate_quantization_report(
            args.quantization_report,
            reference_report,
            reference_hash,
            args.models_dir,
            args.fp32_models_dir,
            args.encoder,
        )
    actual_images, actual_texts, used_model_hashes = load_outputs(
        args,
        pixel_values,
        input_ids,
        attention_mask,
    )
    if args.precision == "int8":
        if used_model_hashes != expected_quantized_hashes:
            raise ValueError("INT8 model hashes differ from the quantization report.")

    report: dict[str, Any] = {
        "precision": args.precision,
        "encoder": args.encoder,
        "checkpoint": {
            "model_id": reference_report["model_id"],
            "revision": reference_report["model_revision"],
        },
        "artifact_sha256": {
            "reference.npz": reference_hash,
            "image_encoder_fp32.tflite": None,
            "text_encoder_fp32.tflite": None,
        },
        "models_used_sha256": {
            f"{name}_encoder_{args.precision}.tflite": digest
            for name, digest in used_model_hashes.items()
        },
        "metrics": {},
        "retrieval": [],
    }
    if args.precision == "fp32":
        for encoder in ("image", "text"):
            model_path = args.models_dir / f"{encoder}_encoder_fp32.tflite"
            if model_path.is_file():
                report["artifact_sha256"][f"{encoder}_encoder_fp32.tflite"] = (
                    used_model_hashes.get(encoder) or sha256_file(model_path)
                )
    else:
        report["source_fp32_model_sha256"] = (
            quantization_report.get("source_fp32_model_sha256")
            if quantization_report is not None
            else None
        )

    if actual_images is not None:
        report["metrics"]["image"] = vector_metrics(reference_images, actual_images)
    if actual_texts is not None:
        report["metrics"]["text"] = vector_metrics(reference_texts, actual_texts)

    comparison_images = actual_images if actual_images is not None else reference_images
    comparison_texts = actual_texts if actual_texts is not None else reference_texts
    reference_scores = cosine_scores(reference_texts, reference_images)
    comparison_scores = cosine_scores(comparison_texts, comparison_images)
    prompt_indices = {prompt: index for index, prompt in enumerate(prompts)}
    with args.cases.open("r", encoding="utf-8") as file:
        cases = json.load(file)
    for query in cases["visual_queries"]:
        text = query["text"]
        if text not in prompt_indices:
            raise ValueError(f"Query missing from reference fixture: {text}")
        row = prompt_indices[text]
        reference_order = np.argsort(-reference_scores[row])
        comparison_order = np.argsort(-comparison_scores[row])
        report["retrieval"].append(
            {
                "query": text,
                "expected_category": query["expected_category"],
                "reference_top_category": image_categories[int(reference_order[0])],
                "litert_top_category": image_categories[int(comparison_order[0])],
                "reference_top1_matches_expected": (
                    image_categories[int(reference_order[0])] == query["expected_category"]
                ),
                "litert_top1_matches_expected": (
                    image_categories[int(comparison_order[0])] == query["expected_category"]
                ),
                "reference_litert_top1_agree": int(reference_order[0])
                == int(comparison_order[0]),
                "reference_scores": reference_scores[row].tolist(),
                "litert_scores": comparison_scores[row].tolist(),
            }
        )

    if args.precision == "fp32":
        if all(supplied_thresholds):
            passed = all(
                metric["cosine_similarity_min"] >= args.min_cosine_similarity
                and metric["mean_absolute_error"] <= args.max_mae
                and metric["max_absolute_error"] <= args.max_absolute_error
                for metric in report["metrics"].values()
            )
            report["parity_gate"] = {
                "status": "passed" if passed else "failed",
                "thresholds": {
                    "min_cosine_similarity": args.min_cosine_similarity,
                    "max_mae": args.max_mae,
                    "max_absolute_error": args.max_absolute_error,
                },
                "evaluated_encoders": sorted(report["metrics"]),
            }
        else:
            report["parity_gate"] = {
                "status": "not-evaluated",
                "reason": "Pass all three explicit thresholds to produce a parity decision.",
                "evaluated_encoders": sorted(report["metrics"]),
            }
    else:
        report["parity_gate"] = {"status": "not-applicable"}

    with fixture_path.open("xb") as file:
        output_fixtures: dict[str, np.ndarray] = {
            "image_ids": np.asarray(image_ids),
            "prompt_texts": np.asarray(prompts),
        }
        if actual_images is not None:
            output_fixtures["image_embeddings"] = actual_images
        if actual_texts is not None:
            output_fixtures["text_embeddings"] = actual_texts
        np.savez_compressed(file, **output_fixtures)
    with report_path.open("x", encoding="utf-8") as file:
        json.dump(report, file, ensure_ascii=False, indent=2)
    print(json.dumps(report, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
