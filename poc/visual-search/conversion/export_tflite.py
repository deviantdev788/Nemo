from __future__ import annotations

import argparse
from pathlib import Path

import litert_torch
import numpy as np
import torch

from common import ImageEncoder, TextEncoder, load_reference


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Convert separate TinyCLIP image and text towers to FP32 LiteRT."
    )
    parser.add_argument("--model-dir", type=Path, required=True)
    parser.add_argument("--reference", type=Path, default=Path("artifacts/reference/reference.npz"))
    parser.add_argument("--output-dir", type=Path, default=Path("artifacts/litert"))
    parser.add_argument(
        "--encoder",
        choices=("image", "text", "both"),
        default="both",
        help="Select one tower to test independently, or attempt both.",
    )
    return parser.parse_args()


def main() -> None:
    args = parse_args()
    if not args.reference.is_file():
        raise FileNotFoundError(
            f"Reference fixture not found: {args.reference}. Run reference.py first."
        )
    model, _, _ = load_reference(args.model_dir)
    with np.load(args.reference, allow_pickle=False) as fixture:
        pixel_values = torch.from_numpy(fixture["pixel_values"][:1]).to(dtype=torch.float32)
        input_ids = torch.from_numpy(fixture["input_ids"][:1]).to(dtype=torch.int32)
        attention_mask = torch.from_numpy(fixture["attention_mask"][:1]).to(dtype=torch.int32)

    args.output_dir.mkdir(parents=True, exist_ok=True)
    image_wrapper = ImageEncoder(model).eval()
    text_wrapper = TextEncoder(model).eval()

    if args.encoder in ("image", "both"):
        print("Converting image encoder (FP32); this may fail on unsupported graph operations.")
        image_edge_model = litert_torch.convert(image_wrapper, (pixel_values,))
        image_path = args.output_dir / "image_encoder.tflite"
        image_edge_model.export(str(image_path))
        print(f"Exported image encoder: {image_path} ({image_path.stat().st_size} bytes)")

    if args.encoder in ("text", "both"):
        print("Converting text encoder (FP32); this may fail on unsupported graph operations.")
        text_edge_model = litert_torch.convert(
            text_wrapper,
            (input_ids, attention_mask),
        )
        text_path = args.output_dir / "text_encoder.tflite"
        text_edge_model.export(str(text_path))
        print(f"Exported text encoder: {text_path} ({text_path.stat().st_size} bytes)")

    print("Python export only; Android runtime compatibility has not been tested.")


if __name__ == "__main__":
    main()
