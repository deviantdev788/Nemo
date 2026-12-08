from __future__ import annotations

import argparse
import json
from pathlib import Path
from typing import Any

import litert_torch
import numpy as np
import torch

from common import load_cases, to_numpy


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Compare exported FP32 LiteRT encoders with PyTorch reference outputs."
    )
    parser.add_argument(
        "--encoder",
        choices=("image", "text", "both"),
        default="both",
        help="Compare one exported encoder independently, or compare both.",
    )
    parser.add_argument("--cases", type=Path, default=Path("cases.json"))
    parser.add_argument("--reference", type=Path, default=Path("artifacts/reference/reference.npz"))
    parser.add_argument("--models-dir", type=Path, default=Path("artifacts/litert"))
    parser.add_argument("--output-dir", type=Path, default=Path("artifacts/litert"))
    return parser.parse_args()


def load_litert_vectors(
    encoder: str,
    image_model_path: Path,
    text_model_path: Path,
    pixel_values: np.ndarray,
    input_ids: np.ndarray,
    attention_mask: np.ndarray,
) -> tuple[np.ndarray | None, np.ndarray | None]:
    image_outputs: np.ndarray | None = None
    text_outputs: np.ndarray | None = None
    with torch.inference_mode():
        if encoder in ("image", "both"):
            image_model = litert_torch.load(str(image_model_path))
            image_vectors = []
            for image in pixel_values:
                output = image_model(torch.from_numpy(image[None, ...]).to(dtype=torch.float32))
                image_vectors.append(to_numpy(output).reshape(-1))
            image_outputs = np.stack(image_vectors).astype(np.float32)

        if encoder in ("text", "both"):
            text_model = litert_torch.load(str(text_model_path))
            text_vectors = []
            for ids, mask in zip(input_ids, attention_mask):
                output = text_model(
                    torch.from_numpy(ids[None, ...]).to(dtype=torch.int32),
                    torch.from_numpy(mask[None, ...]).to(dtype=torch.int32),
                )
                text_vectors.append(to_numpy(output).reshape(-1))
            text_outputs = np.stack(text_vectors).astype(np.float32)

    return image_outputs, text_outputs


def vector_metrics(reference: np.ndarray, actual: np.ndarray) -> dict[str, Any]:
    if reference.shape != actual.shape:
        raise ValueError(f"Output shape mismatch: reference={reference.shape}, LiteRT={actual.shape}")
    if not np.isfinite(reference).all() or not np.isfinite(actual).all():
        raise ValueError("Non-finite values found in encoder output")

    difference = actual - reference
    reference_norms = np.linalg.norm(reference, axis=1)
    actual_norms = np.linalg.norm(actual, axis=1)
    if np.any(reference_norms == 0) or np.any(actual_norms == 0):
        raise ValueError("At least one encoder output is a zero vector")
    cosine = np.sum(reference * actual, axis=1) / (reference_norms * actual_norms)
    return {
        "shape": list(reference.shape),
        "max_absolute_error": float(np.max(np.abs(difference))),
        "mean_absolute_error": float(np.mean(np.abs(difference))),
        "root_mean_square_error": float(np.sqrt(np.mean(np.square(difference)))),
        "cosine_similarity_mean": float(np.mean(cosine)),
        "cosine_similarity_min": float(np.min(cosine)),
        "per_vector_cosine_similarity": cosine.tolist(),
    }


def cosine_scores(left: np.ndarray, right: np.ndarray) -> np.ndarray:
    left_norms = np.linalg.norm(left, axis=1, keepdims=True)
    right_norms = np.linalg.norm(right, axis=1, keepdims=True)
    if np.any(left_norms == 0) or np.any(right_norms == 0):
        raise ValueError("Cannot calculate cosine similarity for a zero vector")
    return (left / left_norms) @ (right / right_norms).T


def rowwise_order_agreement(
    reference: np.ndarray,
    actual: np.ndarray,
    exclude_diagonal: bool = False,
) -> dict[str, Any]:
    if reference.shape != actual.shape or reference.ndim != 2:
        raise ValueError("Ranking matrices must have the same two-dimensional shape")

    per_row: list[float | None] = []
    for row_index in range(reference.shape[0]):
        columns = np.arange(reference.shape[1])
        if exclude_diagonal and reference.shape[0] == reference.shape[1]:
            columns = columns[columns != row_index]
        ref_row = reference[row_index, columns]
        actual_row = actual[row_index, columns]
        if ref_row.size < 2:
            per_row.append(None)
            continue

        agreements = []
        for first in range(ref_row.size):
            for second in range(first + 1, ref_row.size):
                ref_delta = ref_row[first] - ref_row[second]
                actual_delta = actual_row[first] - actual_row[second]
                if ref_delta == 0:
                    continue
                agreements.append((ref_delta > 0) == (actual_delta > 0))
        per_row.append(float(np.mean(agreements)) if agreements else None)

    valid_rows = [value for value in per_row if value is not None]
    if not valid_rows:
        mean = None
    else:
        mean = float(np.mean(valid_rows))
    return {"mean": mean, "per_query": per_row}


def rank_image_ids(scores: np.ndarray, image_ids: list[str]) -> list[str]:
    return [image_ids[index] for index in np.argsort(-scores).tolist()]


def main() -> None:
    args = parse_args()
    cases = load_cases(args.cases)
    image_path = args.models_dir / "image_encoder.tflite"
    text_path = args.models_dir / "text_encoder.tflite"
    required_paths = [args.reference]
    if args.encoder in ("image", "both"):
        required_paths.append(image_path)
    if args.encoder in ("text", "both"):
        required_paths.append(text_path)
    for path in required_paths:
        if not path.is_file():
            raise FileNotFoundError(f"Required experiment artifact not found: {path}")

    with np.load(args.reference, allow_pickle=False) as fixture:
        image_ids = fixture["image_ids"].tolist()
        prompts = fixture["prompt_texts"].tolist()
        reference_images = fixture["image_embeddings"].astype(np.float32)
        reference_texts = fixture["text_embeddings"].astype(np.float32)
        pixel_values = fixture["pixel_values"].astype(np.float32)
        input_ids = fixture["input_ids"].astype(np.int32)
        attention_mask = fixture["attention_mask"].astype(np.int32)

    actual_images, actual_texts = load_litert_vectors(
        args.encoder,
        image_path,
        text_path,
        pixel_values,
        input_ids,
        attention_mask,
    )
    report: dict[str, Any] = {
        "status": "measured; no acceptance threshold applied",
        "encoders_tested": (
            ["image", "text"] if args.encoder == "both" else [args.encoder]
        ),
        "note": (
            "Python LiteRT parity is not Android runtime validation. For retrieval "
            "metrics, an unselected encoder uses its PyTorch reference embeddings."
        ),
        "ranking_metric_notes": {
            "top5_overlap": (
                "Count of shared image IDs in the reference and LiteRT top-five lists; "
                "not a percentage."
            )
        },
    }

    if actual_images is not None:
        report["image_encoder"] = vector_metrics(reference_images, actual_images)
    if actual_texts is not None:
        report["text_encoder"] = vector_metrics(reference_texts, actual_texts)

    text_rankings = []
    prompt_indices = {prompt: index for index, prompt in enumerate(prompts)}
    image_index = {image_id: index for index, image_id in enumerate(image_ids)}
    comparison_images = actual_images if actual_images is not None else reference_images
    comparison_texts = actual_texts if actual_texts is not None else reference_texts
    reference_text_image = cosine_scores(reference_texts, reference_images)
    actual_text_image = cosine_scores(comparison_texts, comparison_images)
    for expectation in cases["text_to_image_expectations"]:
        prompt = expectation["prompt"]
        if prompt not in prompt_indices:
            raise ValueError(f"Expected prompt is not in reference fixture: {prompt}")
        prompt_index = prompt_indices[prompt]
        ref_ranking = rank_image_ids(reference_text_image[prompt_index], image_ids)
        edge_ranking = rank_image_ids(actual_text_image[prompt_index], image_ids)
        expected_id = expectation["expected_image_id"]
        text_rankings.append(
            {
                "prompt": prompt,
                "expected_image_id": expected_id,
                "reference_ranking": ref_ranking,
                "litert_ranking": edge_ranking,
                "reference_expected_top1": ref_ranking[0] == expected_id,
                "litert_expected_top1": edge_ranking[0] == expected_id,
                "top1_matches_reference": edge_ranking[0] == ref_ranking[0],
                "top5_overlap": len(set(ref_ranking[:5]) & set(edge_ranking[:5])),
            }
        )

    report["text_to_image"] = {
        "reference_litert_score_max_absolute_error": float(
            np.max(np.abs(reference_text_image - actual_text_image))
        ),
        "pairwise_order_agreement": rowwise_order_agreement(
            reference_text_image,
            actual_text_image,
        ),
        "cases": text_rankings,
    }

    if actual_images is not None:
        reference_image_image = cosine_scores(reference_images, reference_images)
        actual_image_image = cosine_scores(actual_images, actual_images)
        image_similarity = []
        for expectation in cases["image_similarity_expectations"]:
            query_id = expectation["query_image_id"]
            similar_id = expectation["more_similar_image_id"]
            less_similar_id = expectation["less_similar_image_id"]
            query = image_index[query_id]
            similar = image_index[similar_id]
            less_similar = image_index[less_similar_id]
            ref_margin = float(
                reference_image_image[query, similar] - reference_image_image[query, less_similar]
            )
            edge_margin = float(
                actual_image_image[query, similar] - actual_image_image[query, less_similar]
            )
            image_similarity.append(
                {
                    **expectation,
                    "reference_similar_score": float(reference_image_image[query, similar]),
                    "reference_less_similar_score": float(reference_image_image[query, less_similar]),
                    "litert_similar_score": float(actual_image_image[query, similar]),
                    "litert_less_similar_score": float(actual_image_image[query, less_similar]),
                    "reference_order_correct": ref_margin > 0,
                    "litert_order_correct": edge_margin > 0,
                    "margin_absolute_error": abs(ref_margin - edge_margin),
                }
            )
        report["image_to_image"] = {
            "reference_litert_score_max_absolute_error": float(
                np.max(np.abs(reference_image_image - actual_image_image))
            ),
            "pairwise_order_agreement": rowwise_order_agreement(
                reference_image_image,
                actual_image_image,
                exclude_diagonal=True,
            ),
            "cases": image_similarity,
        }

    model_file_sizes = {}
    if actual_images is not None:
        model_file_sizes["image_encoder"] = image_path.stat().st_size
    if actual_texts is not None:
        model_file_sizes["text_encoder"] = text_path.stat().st_size
    model_file_sizes["tested_encoders_total"] = sum(
        size for name, size in model_file_sizes.items() if name != "tested_encoders_total"
    )
    if args.encoder == "both":
        model_file_sizes["two_encoder_total"] = model_file_sizes["tested_encoders_total"]
    report["model_file_sizes_bytes"] = model_file_sizes

    args.output_dir.mkdir(parents=True, exist_ok=True)
    with (args.output_dir / "comparison_report.json").open("w", encoding="utf-8") as file:
        json.dump(report, file, ensure_ascii=False, indent=2)
    output_fixtures = {
        "prompt_texts": np.asarray(prompts),
        "image_ids": np.asarray(image_ids),
    }
    if actual_images is not None:
        output_fixtures["image_embeddings"] = actual_images
    if actual_texts is not None:
        output_fixtures["text_embeddings"] = actual_texts
    np.savez_compressed(args.output_dir / "litert_outputs.npz", **output_fixtures)
    print(json.dumps(report, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
