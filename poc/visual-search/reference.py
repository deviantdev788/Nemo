from __future__ import annotations

import argparse
import hashlib
import json
import re
from pathlib import Path
from typing import Any

import numpy as np
import torch
from huggingface_hub import HfApi
from PIL import Image
from transformers import CLIPModel, CLIPProcessor


MODEL_ID = "wkcn/TinyCLIP-ViT-8M-16-Text-3M-YFCC15M"
IMAGE_SIZE = 224
TEXT_LENGTH = 77
EMBEDDING_DIMENSION = 512
PERSISTENT_ROOT = Path("/content/drive/MyDrive/Nemo_AI/visual-search")
CORE_SNAPSHOT_FILES = {
    "config.json",
    "preprocessor_config.json",
    "tokenizer.json",
}


class ImageEncoder(torch.nn.Module):
    def __init__(self, model: CLIPModel) -> None:
        super().__init__()
        self.vision_model = model.vision_model
        self.visual_projection = model.visual_projection

    def forward(self, pixel_values: torch.Tensor) -> torch.Tensor:
        pooled = self.vision_model(pixel_values=pixel_values, return_dict=False)[1]
        projected = self.visual_projection(pooled)
        return torch.nn.functional.normalize(projected, p=2, dim=-1)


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
        projected = self.text_projection(pooled)
        return torch.nn.functional.normalize(projected, p=2, dim=-1)


def validate_drive_output_dir(path: Path) -> Path:
    drive_mount = Path("/content/drive")
    my_drive = drive_mount / "MyDrive"
    if not drive_mount.is_mount() or not my_drive.is_dir():
        raise RuntimeError(
            "Google Drive is not mounted at /content/drive. In Colab, run "
            "`drive.mount('/content/drive')` before writing POC artifacts."
        )

    root = PERSISTENT_ROOT.resolve()
    output_dir = path.expanduser().resolve()
    if output_dir != root and root not in output_dir.parents:
        raise ValueError(
            f"Generated artifacts must stay under {PERSISTENT_ROOT}; got {path}."
        )
    output_dir.mkdir(parents=True, exist_ok=True)
    return output_dir


def ensure_new_output_files(paths: list[Path]) -> None:
    existing = [str(path) for path in paths if path.exists()]
    if existing:
        raise FileExistsError(
            "Refusing to overwrite existing POC artifacts. Choose a new "
            f"versioned output directory: {', '.join(existing)}"
        )


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as file:
        for chunk in iter(lambda: file.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def snapshot_file_hashes(path: Path) -> tuple[str, str, int]:
    size = path.stat().st_size
    sha256 = hashlib.sha256()
    git_blob_sha1 = hashlib.sha1(f"blob {size}\0".encode("ascii"))
    with path.open("rb") as file:
        for chunk in iter(lambda: file.read(1024 * 1024), b""):
            sha256.update(chunk)
            git_blob_sha1.update(chunk)
    return sha256.hexdigest(), git_blob_sha1.hexdigest(), size


def verify_checkpoint_provenance(model_dir: Path, revision: str) -> dict[str, Any]:
    if not re.fullmatch(r"[0-9a-f]{40}", revision):
        raise ValueError(
            "--model-revision must be a lowercase, full 40-character Hugging Face commit SHA."
        )
    if not model_dir.is_dir():
        raise FileNotFoundError(f"Checkpoint directory not found: {model_dir}")

    info = HfApi().model_info(
        repo_id=MODEL_ID,
        revision=revision,
        files_metadata=True,
    )
    resolved_revision = getattr(info, "sha", None)
    if not resolved_revision or resolved_revision.lower() != revision.lower():
        raise RuntimeError(
            f"Hugging Face resolved {MODEL_ID}@{revision} to "
            f"{resolved_revision!r}; checkpoint provenance cannot be established."
        )

    remote_files = {
        sibling.rfilename: sibling
        for sibling in (getattr(info, "siblings", None) or [])
    }
    local_files = {
        path.relative_to(model_dir).as_posix(): path
        for path in model_dir.rglob("*")
        if path.is_file() and ".cache" not in path.relative_to(model_dir).parts
    }
    if not CORE_SNAPSHOT_FILES.issubset(local_files):
        missing = sorted(CORE_SNAPSHOT_FILES - set(local_files))
        raise RuntimeError(
            "Local checkpoint is missing required processor/model files: "
            + ", ".join(missing)
        )
    if not any(name.endswith(".safetensors") for name in local_files):
        raise RuntimeError(
            "The local snapshot has no safetensors weights; the loader is "
            "intentionally restricted to safetensors."
        )
    if set(local_files) != set(remote_files):
        missing = sorted(set(remote_files) - set(local_files))
        extra = sorted(set(local_files) - set(remote_files))
        raise RuntimeError(
            "Local files do not match the selected Hugging Face snapshot. "
            f"Missing: {missing}; extra: {extra}."
        )

    verified_files: list[dict[str, Any]] = []
    for name in sorted(remote_files):
        local_path = local_files[name]
        sibling = remote_files[name]
        local_sha256, local_git_blob, local_size = snapshot_file_hashes(local_path)
        remote_size = getattr(sibling, "size", None)
        if remote_size is not None and int(remote_size) != local_size:
            raise RuntimeError(f"Snapshot file size differs from Hub metadata: {name}")

        lfs = getattr(sibling, "lfs", None)
        remote_lfs_sha256 = (
            lfs.get("sha256") if isinstance(lfs, dict) else getattr(lfs, "sha256", None)
        )
        remote_blob_id = getattr(sibling, "blob_id", None)
        if remote_lfs_sha256:
            if local_sha256.lower() != str(remote_lfs_sha256).lower():
                raise RuntimeError(f"Snapshot SHA-256 differs from Hub metadata: {name}")
            remote_hash_type = "lfs_sha256"
            remote_hash = str(remote_lfs_sha256)
        elif remote_blob_id:
            if local_git_blob.lower() != str(remote_blob_id).lower():
                raise RuntimeError(f"Snapshot Git blob hash differs from Hub metadata: {name}")
            remote_hash_type = "git_blob_sha1"
            remote_hash = str(remote_blob_id)
        else:
            raise RuntimeError(
                f"Hugging Face supplied no verifiable file hash for {name}; "
                "refusing to accept this checkpoint as verified."
            )

        verified_files.append(
            {
                "path": name,
                "size_bytes": local_size,
                "sha256": local_sha256,
                "hub_hash_type": remote_hash_type,
                "hub_hash": remote_hash,
            }
        )

    return {
        "repo_id": MODEL_ID,
        "requested_revision": revision,
        "resolved_revision": resolved_revision,
        "revision_verified": True,
        "verification_source": "Hugging Face Hub file metadata; no weights downloaded",
        "files": verified_files,
    }


def snapshot_sha256_map(provenance: dict[str, Any]) -> dict[str, str]:
    return {entry["path"]: entry["sha256"] for entry in provenance["files"]}


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Generate TinyCLIP PyTorch reference embeddings and token fixtures."
    )
    parser.add_argument("--model-dir", type=Path, required=True)
    parser.add_argument("--cases", type=Path, default=Path(__file__).with_name("cases.json"))
    parser.add_argument("--input-dir", type=Path, required=True)
    parser.add_argument(
        "--output-dir",
        type=Path,
        default=PERSISTENT_ROOT / "reference",
    )
    parser.add_argument(
        "--model-revision",
        required=True,
        help="Full 40-character Hugging Face commit SHA for the selected snapshot.",
    )
    return parser.parse_args()


def load_model_and_processor(model_dir: Path) -> tuple[CLIPModel, CLIPProcessor]:
    if not model_dir.is_dir():
        raise FileNotFoundError(
            f"Checkpoint directory not found: {model_dir}. "
            "Place the TinyCLIP snapshot there manually; no weights are downloaded."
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
        raise RuntimeError(
            f"Checkpoint did not load cleanly: {json.dumps(mismatches, indent=2)}"
        )

    model = model.float().eval()
    if model.config.vision_config.image_size != IMAGE_SIZE:
        raise ValueError(
            f"Expected {IMAGE_SIZE}px TinyCLIP inputs, got "
            f"{model.config.vision_config.image_size}."
        )
    if model.config.text_config.max_position_embeddings != TEXT_LENGTH:
        raise ValueError(
            f"Expected {TEXT_LENGTH} text positions, got "
            f"{model.config.text_config.max_position_embeddings}."
        )
    if model.config.projection_dim != EMBEDDING_DIMENSION:
        raise ValueError(
            f"Expected {EMBEDDING_DIMENSION}-dimensional projections, got "
            f"{model.config.projection_dim}."
        )
    return model, processor


def load_cases(path: Path) -> dict[str, Any]:
    with path.open("r", encoding="utf-8") as file:
        cases = json.load(file)

    if not cases.get("images") or not cases.get("visual_queries"):
        raise ValueError("cases.json must define at least one image and visual query.")
    if not cases.get("tokenizer_probes"):
        raise ValueError("cases.json must include tokenizer_probes.")

    categories = {item["category"] for item in cases["images"]}
    image_ids = [item["id"] for item in cases["images"]]
    if len(set(image_ids)) != len(image_ids):
        raise ValueError("Image IDs in cases.json must be unique.")
    for query in cases["visual_queries"]:
        if query["expected_category"] not in categories:
            raise ValueError(
                f"Expected category {query['expected_category']!r} has no test image."
            )
    return cases


def load_images(
    cases: dict[str, Any],
    input_dir: Path,
) -> tuple[list[str], list[str], list[Image.Image]]:
    root = input_dir.resolve()
    image_ids: list[str] = []
    categories: list[str] = []
    images: list[Image.Image] = []
    for item in cases["images"]:
        path = (root / item["path"]).resolve()
        if not path.is_relative_to(root):
            raise ValueError(f"Image path must stay under {root}: {item['path']}")
        if not path.is_file():
            raise FileNotFoundError(f"Test image not found: {path}")
        with Image.open(path) as source:
            images.append(source.convert("RGB"))
        image_ids.append(item["id"])
        categories.append(item["category"])
    return image_ids, categories, images


def unique_prompts(cases: dict[str, Any]) -> list[str]:
    prompts = [
        item["text"] for item in cases["visual_queries"] + cases["tokenizer_probes"]
    ]
    return list(dict.fromkeys(prompts))


def verify_token_ids(
    processor: CLIPProcessor,
    input_ids: np.ndarray,
    attention_mask: np.ndarray,
    model_vocab_size: int,
) -> dict[str, Any]:
    tokenizer = processor.tokenizer
    special_ids = {
        "bos": tokenizer.bos_token_id,
        "eos": tokenizer.eos_token_id,
        "pad": tokenizer.pad_token_id,
    }
    if any(token_id is None for token_id in special_ids.values()):
        raise ValueError(f"Processor tokenizer is missing special-token IDs: {special_ids}")
    if input_ids.shape[1] != TEXT_LENGTH or attention_mask.shape != input_ids.shape:
        raise ValueError(
            f"Expected token and mask shapes [N, {TEXT_LENGTH}], got "
            f"{input_ids.shape} and {attention_mask.shape}."
        )
    if input_ids.size and (input_ids.min() < 0 or input_ids.max() >= model_vocab_size):
        raise ValueError("Processor emitted a token ID outside the model vocabulary.")

    for row_index, (ids, mask) in enumerate(zip(input_ids, attention_mask)):
        active_length = int(mask.sum())
        if active_length < 2:
            raise ValueError(f"Token row {row_index} has no complete text sequence.")
        if ids[0] != special_ids["bos"]:
            raise ValueError(f"Token row {row_index} does not begin with the processor BOS ID.")
        if ids[active_length - 1] != special_ids["eos"]:
            raise ValueError(f"Token row {row_index} does not end with the processor EOS ID.")
        if np.any(mask[:active_length] != 1) or np.any(mask[active_length:] != 0):
            raise ValueError(f"Token row {row_index} has an invalid attention mask.")
        if np.any(ids[active_length:] != special_ids["pad"]):
            raise ValueError(f"Token row {row_index} padding differs from the processor PAD ID.")

    return {
        "processor_special_tokens": {
            "bos_token": tokenizer.bos_token,
            "bos_token_id": special_ids["bos"],
            "eos_token": tokenizer.eos_token,
            "eos_token_id": special_ids["eos"],
            "pad_token": tokenizer.pad_token,
            "pad_token_id": special_ids["pad"],
        },
        "sequence_length": TEXT_LENGTH,
        "rows_verified": int(input_ids.shape[0]),
    }


def to_numpy(value: Any) -> np.ndarray:
    if isinstance(value, torch.Tensor):
        return value.detach().cpu().numpy()
    return np.asarray(value)


def main() -> None:
    args = parse_args()
    output_dir = validate_drive_output_dir(args.output_dir)
    reference_path = output_dir / "reference.npz"
    token_ids_path = output_dir / "token_ids.json"
    report_path = output_dir / "reference_report.json"
    ensure_new_output_files([reference_path, token_ids_path, report_path])

    provenance = verify_checkpoint_provenance(args.model_dir, args.model_revision)
    cases = load_cases(args.cases)
    image_ids, image_categories, images = load_images(cases, args.input_dir)
    prompts = unique_prompts(cases)
    model, processor = load_model_and_processor(args.model_dir)

    encoded_text = processor(
        text=prompts,
        padding="max_length",
        truncation=True,
        max_length=TEXT_LENGTH,
        return_tensors="pt",
    )
    encoded_images = processor(images=images, return_tensors="pt")
    pixel_values = encoded_images["pixel_values"]
    if tuple(pixel_values.shape[1:]) != (3, IMAGE_SIZE, IMAGE_SIZE):
        raise ValueError(f"Unexpected processor image shape: {tuple(pixel_values.shape)}")

    input_ids = encoded_text["input_ids"].to(dtype=torch.int32)
    attention_mask = encoded_text["attention_mask"].to(dtype=torch.int32)
    token_validation = verify_token_ids(
        processor,
        to_numpy(input_ids),
        to_numpy(attention_mask),
        model.config.text_config.vocab_size,
    )
    tokenizer = processor.tokenizer
    tokenizer_fixture = {
        "model_id": MODEL_ID,
        "model_revision": args.model_revision,
        **token_validation,
        "model_config_special_token_ids": {
            "bos_token_id": model.config.text_config.bos_token_id,
            "eos_token_id": model.config.text_config.eos_token_id,
            "pad_token_id": model.config.text_config.pad_token_id,
        },
        "config_ids_match_processor": {
            "bos": tokenizer.bos_token_id == model.config.text_config.bos_token_id,
            "eos": tokenizer.eos_token_id == model.config.text_config.eos_token_id,
            "pad": tokenizer.pad_token_id == model.config.text_config.pad_token_id,
        },
        "sequences": [
            {
                "text": text,
                "input_ids": to_numpy(input_ids[index]).tolist(),
                "attention_mask": to_numpy(attention_mask[index]).tolist(),
                "tokens": tokenizer.convert_ids_to_tokens(
                    to_numpy(input_ids[index]).tolist()
                ),
            }
            for index, text in enumerate(prompts)
        ],
    }

    with torch.inference_mode():
        image_embeddings = model.get_image_features(pixel_values=pixel_values)
        text_embeddings = model.get_text_features(
            input_ids=input_ids.to(dtype=torch.long),
            attention_mask=attention_mask.to(dtype=torch.long),
        )

    image_array = to_numpy(image_embeddings).astype(np.float32)
    text_array = to_numpy(text_embeddings).astype(np.float32)
    if image_array.shape != (len(image_ids), EMBEDDING_DIMENSION):
        raise ValueError(f"Unexpected image embedding shape: {image_array.shape}")
    if text_array.shape != (len(prompts), EMBEDDING_DIMENSION):
        raise ValueError(f"Unexpected text embedding shape: {text_array.shape}")

    with reference_path.open("xb") as file:
        np.savez_compressed(
            file,
            image_ids=np.asarray(image_ids),
            image_categories=np.asarray(image_categories),
            prompt_texts=np.asarray(prompts),
            image_embeddings=image_array,
            text_embeddings=text_array,
            pixel_values=to_numpy(pixel_values).astype(np.float32),
            input_ids=to_numpy(input_ids).astype(np.int32),
            attention_mask=to_numpy(attention_mask).astype(np.int32),
        )
    with token_ids_path.open("x", encoding="utf-8") as file:
        json.dump(tokenizer_fixture, file, ensure_ascii=False, indent=2)
    with report_path.open("x", encoding="utf-8") as file:
        json.dump(
            {
                "model_id": MODEL_ID,
                "model_revision": args.model_revision,
                "checkpoint_provenance": provenance,
                "reference_file": str(reference_path),
                "reference_sha256": sha256_file(reference_path),
                "image_size": IMAGE_SIZE,
                "text_length": TEXT_LENGTH,
                "embedding_dimension": EMBEDDING_DIMENSION,
                "images": [
                    {"id": image_id, "category": category}
                    for image_id, category in zip(image_ids, image_categories)
                ],
                "prompts": prompts,
                "token_id_validation": tokenizer_fixture,
            },
            file,
            ensure_ascii=False,
            indent=2,
        )
    print(f"Reference fixtures saved to {output_dir}")


if __name__ == "__main__":
    main()
