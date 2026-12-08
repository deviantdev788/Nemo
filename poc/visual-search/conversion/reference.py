from __future__ import annotations

import argparse
import json
from pathlib import Path
from typing import Any

import numpy as np
import torch

from common import (
    IMAGE_SIZE,
    MODEL_ID,
    TEXT_LENGTH,
    load_cases,
    load_images,
    load_reference,
    tokenize,
    to_numpy,
)


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Generate TinyCLIP PyTorch reference outputs and tokenizer fixtures."
    )
    parser.add_argument("--model-dir", type=Path, required=True)
    parser.add_argument("--cases", type=Path, default=Path("cases.json"))
    parser.add_argument("--input-root", type=Path, default=Path("."))
    parser.add_argument("--output-dir", type=Path, default=Path("artifacts/reference"))
    parser.add_argument(
        "--model-revision",
        required=True,
        help="Hugging Face commit SHA for the manually downloaded model snapshot.",
    )
    return parser.parse_args()


def unique_prompts(cases: dict[str, Any]) -> list[str]:
    prompts: list[str] = []
    for prompt in cases["prompts"] + cases["tokenizer_prompts"]:
        if prompt not in prompts:
            prompts.append(prompt)
    return prompts


def main() -> None:
    args = parse_args()
    cases = load_cases(args.cases)
    image_ids, images = load_images(cases, args.input_root)
    prompts = unique_prompts(cases)
    tokenizer_prompts = cases["tokenizer_prompts"]

    model, processor, _ = load_reference(args.model_dir)
    tokenizer = processor.tokenizer

    with torch.inference_mode():
        image_inputs = processor(images=images, return_tensors="pt")
        token_ids, attention_mask = tokenize(processor, prompts)
        tokenizer_fixture_ids, tokenizer_fixture_mask = tokenize(processor, tokenizer_prompts)

        reference_images = model.get_image_features(pixel_values=image_inputs["pixel_values"])
        reference_texts = model.get_text_features(
            input_ids=token_ids.to(dtype=torch.long),
            attention_mask=attention_mask.to(dtype=torch.long),
        )

    image_embeddings = to_numpy(reference_images).astype(np.float32)
    text_embeddings = to_numpy(reference_texts).astype(np.float32)
    pixel_values = to_numpy(image_inputs["pixel_values"]).astype(np.float32)
    token_ids_np = to_numpy(token_ids).astype(np.int32)
    attention_mask_np = to_numpy(attention_mask).astype(np.int32)
    fixture_ids_np = to_numpy(tokenizer_fixture_ids).astype(np.int32)
    fixture_mask_np = to_numpy(tokenizer_fixture_mask).astype(np.int32)

    args.output_dir.mkdir(parents=True, exist_ok=True)
    np.savez_compressed(
        args.output_dir / "reference.npz",
        image_ids=np.asarray(image_ids),
        prompt_texts=np.asarray(prompts),
        image_embeddings=image_embeddings,
        text_embeddings=text_embeddings,
        pixel_values=pixel_values,
        input_ids=token_ids_np,
        attention_mask=attention_mask_np,
    )

    config_text = model.config.text_config
    tokenizer_fixture = {
        "model_id": MODEL_ID,
        "model_revision": args.model_revision,
        "sequence_length": TEXT_LENGTH,
        "special_tokens": {
            "bos_token": tokenizer.bos_token,
            "bos_token_id": tokenizer.bos_token_id,
            "eos_token": tokenizer.eos_token,
            "eos_token_id": tokenizer.eos_token_id,
            "pad_token": tokenizer.pad_token,
            "pad_token_id": tokenizer.pad_token_id,
        },
        "config_special_token_ids": {
            "bos_token_id": config_text.bos_token_id,
            "eos_token_id": config_text.eos_token_id,
            "pad_token_id": config_text.pad_token_id,
        },
        "processor_output": [
            {
                "text": text,
                "input_ids": fixture_ids_np[index].tolist(),
                "attention_mask": fixture_mask_np[index].tolist(),
                "tokens": tokenizer.convert_ids_to_tokens(fixture_ids_np[index].tolist()),
            }
            for index, text in enumerate(tokenizer_prompts)
        ],
    }
    with (args.output_dir / "token_ids.json").open("w", encoding="utf-8") as file:
        json.dump(tokenizer_fixture, file, ensure_ascii=False, indent=2)

    image_shape = list(image_inputs["pixel_values"].shape)
    report = {
        "model_id": MODEL_ID,
        "model_revision": args.model_revision,
        "model_dir": str(args.model_dir),
        "image_size": IMAGE_SIZE,
        "text_length": TEXT_LENGTH,
        "image_ids": image_ids,
        "prompts": prompts,
        "image_embedding_shape": list(image_embeddings.shape),
        "text_embedding_shape": list(text_embeddings.shape),
        "processor_image_tensor_shape": image_shape,
        "tokenizer_special_tokens": tokenizer_fixture["special_tokens"],
        "config_special_token_ids": tokenizer_fixture["config_special_token_ids"],
        "tokenizer_ids_match_config": {
            "bos": tokenizer.bos_token_id == config_text.bos_token_id,
            "eos": tokenizer.eos_token_id == config_text.eos_token_id,
            "pad": tokenizer.pad_token_id == config_text.pad_token_id,
        },
        "reference_image_text_cosine": cosine_matrix(image_embeddings, text_embeddings).tolist(),
        "note": "Special-token IDs and embeddings are measured from this local reference run.",
    }
    with (args.output_dir / "reference_report.json").open("w", encoding="utf-8") as file:
        json.dump(report, file, ensure_ascii=False, indent=2)

    print(f"Saved reference outputs to {args.output_dir}")
    print("Tokenizer IDs (processor):", tokenizer_fixture["special_tokens"])
    print("Tokenizer IDs (model config):", tokenizer_fixture["config_special_token_ids"])
    print("IDs agree:", report["tokenizer_ids_match_config"])
    print("Image/text embedding shapes:", image_embeddings.shape, text_embeddings.shape)


def cosine_matrix(left: np.ndarray, right: np.ndarray) -> np.ndarray:
    left_norm = np.linalg.norm(left, axis=1, keepdims=True)
    right_norm = np.linalg.norm(right, axis=1, keepdims=True)
    if np.any(left_norm == 0) or np.any(right_norm == 0):
        raise ValueError("Reference encoder produced a zero embedding")
    return (left / left_norm) @ (right / right_norm).T


if __name__ == "__main__":
    main()
