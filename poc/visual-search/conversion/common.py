from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import numpy as np
import torch
from PIL import Image
from transformers import CLIPModel, CLIPProcessor


MODEL_ID = "wkcn/TinyCLIP-ViT-8M-16-Text-3M-YFCC15M"
IMAGE_SIZE = 224
TEXT_LENGTH = 77


class ImageEncoder(torch.nn.Module):
    def __init__(self, model: CLIPModel) -> None:
        super().__init__()
        self.vision_model = model.vision_model
        self.visual_projection = model.visual_projection

    def forward(self, pixel_values: torch.Tensor) -> torch.Tensor:
        pooled = self.vision_model(
            pixel_values=pixel_values,
            return_dict=False,
        )[1]
        return self.visual_projection(pooled)


class TextEncoder(torch.nn.Module):
    def __init__(self, model: CLIPModel) -> None:
        super().__init__()
        self.text_model = model.text_model
        self.text_projection = model.text_projection

    def forward(
        self,
        input_ids: torch.Tensor,
        attention_mask: torch.Tensor,
    ) -> torch.Tensor:
        pooled = self.text_model(
            input_ids=input_ids.to(dtype=torch.long),
            attention_mask=attention_mask.to(dtype=torch.long),
            return_dict=False,
        )[1]
        return self.text_projection(pooled)


def load_reference(model_dir: Path) -> tuple[CLIPModel, CLIPProcessor, dict[str, Any]]:
    if not model_dir.is_dir():
        raise FileNotFoundError(
            f"Model directory does not exist: {model_dir}. "
            "Place the Hugging Face model files there manually; this script does not download weights."
        )

    model, loading_info = CLIPModel.from_pretrained(
        str(model_dir),
        local_files_only=True,
        use_safetensors=True,
        attn_implementation="eager",
        output_loading_info=True,
    )
    processor = CLIPProcessor.from_pretrained(
        str(model_dir),
        local_files_only=True,
    )

    mismatches = {
        key: loading_info.get(key, [])
        for key in ("missing_keys", "unexpected_keys", "mismatched_keys", "error_msgs")
        if loading_info.get(key)
    }
    if mismatches:
        raise RuntimeError(f"Checkpoint did not load cleanly: {json.dumps(mismatches, indent=2)}")

    model = model.float().eval()
    return model, processor, loading_info


def load_cases(path: Path) -> dict[str, Any]:
    with path.open("r", encoding="utf-8") as file:
        cases = json.load(file)
    required = {
        "image_paths",
        "prompts",
        "text_to_image_expectations",
        "image_similarity_expectations",
        "tokenizer_prompts",
    }
    missing = required.difference(cases)
    if missing:
        raise ValueError(f"{path} is missing case fields: {sorted(missing)}")
    if not cases["image_paths"]:
        raise ValueError("cases.json must define at least one image")
    if not cases["prompts"]:
        raise ValueError("cases.json must define at least one prompt")
    return cases


def load_images(cases: dict[str, Any], input_root: Path) -> tuple[list[str], list[Image.Image]]:
    ids: list[str] = []
    images: list[Image.Image] = []
    root = input_root.resolve()
    for item in cases["image_paths"]:
        image_path = (root / item["path"]).resolve()
        if not image_path.is_relative_to(root):
            raise ValueError(f"Image path must stay under {root}: {item['path']}")
        if not image_path.is_file():
            raise FileNotFoundError(f"Test image not found: {image_path}")
        with Image.open(image_path) as source:
            images.append(source.convert("RGB"))
        ids.append(item["id"])
    return ids, images


def tokenize(
    processor: CLIPProcessor,
    prompts: list[str],
) -> tuple[torch.Tensor, torch.Tensor]:
    encoded = processor(
        text=prompts,
        padding="max_length",
        truncation=True,
        max_length=TEXT_LENGTH,
        return_tensors="pt",
    )
    input_ids = encoded["input_ids"].to(dtype=torch.int32)
    attention_mask = encoded["attention_mask"].to(dtype=torch.int32)
    if tuple(input_ids.shape) != (len(prompts), TEXT_LENGTH):
        raise RuntimeError(f"Unexpected token tensor shape: {tuple(input_ids.shape)}")
    return input_ids, attention_mask


def to_numpy(value: Any) -> np.ndarray:
    if isinstance(value, torch.Tensor):
        return value.detach().cpu().numpy()
    return np.asarray(value)
