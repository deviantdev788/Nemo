from __future__ import annotations

import argparse
import json
from pathlib import Path

import litert_torch
import numpy as np
import torch

from reference import (
    MODEL_ID,
    ImageEncoder,
    TextEncoder,
    ensure_new_output_files,
    load_model_and_processor,
    sha256_file,
    snapshot_sha256_map,
    validate_drive_output_dir,
    verify_checkpoint_provenance,
)


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Export TinyCLIP image and text encoders as FP32 LiteRT models."
    )
    parser.add_argument("--model-dir", type=Path, required=True)
    parser.add_argument("--reference", type=Path, required=True)
    parser.add_argument("--reference-report", type=Path, required=True)
    parser.add_argument(
        "--model-revision",
        required=True,
        help="Full 40-character Hugging Face commit SHA for the selected snapshot.",
    )
    parser.add_argument(
        "--output-dir",
        type=Path,
        default=Path("/content/drive/MyDrive/Nemo_AI/visual-search/fp32"),
    )
    parser.add_argument(
        "--encoder",
        choices=("image", "text", "both"),
        default="both",
    )
    return parser.parse_args()


def main() -> None:
    args = parse_args()
    if not args.reference.is_file():
        raise FileNotFoundError(f"Reference fixture not found: {args.reference}")
    if not args.reference_report.is_file():
        raise FileNotFoundError(f"Reference report not found: {args.reference_report}")

    with args.reference_report.open("r", encoding="utf-8") as file:
        reference_report = json.load(file)
    reference_hash = sha256_file(args.reference)
    if reference_report.get("reference_sha256") != reference_hash:
        raise ValueError("Reference report does not match the supplied reference.npz.")
    if (
        reference_report.get("model_id") != MODEL_ID
        or reference_report.get("model_revision") != args.model_revision
    ):
        raise ValueError(
            "The reference fixture and export checkpoint must use the same "
            "TinyCLIP repository and pinned revision."
        )

    provenance = verify_checkpoint_provenance(args.model_dir, args.model_revision)
    reference_provenance = reference_report.get("checkpoint_provenance", {})
    if snapshot_sha256_map(reference_provenance) != snapshot_sha256_map(provenance):
        raise ValueError(
            "Local checkpoint file hashes differ from the checkpoint used to "
            "create the reference fixture."
        )

    output_dir = validate_drive_output_dir(args.output_dir)
    encoders = (
        ("image", "image_encoder_fp32.tflite", "image_encoder_fp32.provenance.json"),
        ("text", "text_encoder_fp32.tflite", "text_encoder_fp32.provenance.json"),
    )
    requested = [entry for entry in encoders if args.encoder in (entry[0], "both")]
    ensure_new_output_files(
        [
            output_dir / filename
            for _, model_filename, provenance_filename in requested
            for filename in (model_filename, provenance_filename)
        ]
    )

    model, _ = load_model_and_processor(args.model_dir)
    with np.load(args.reference, allow_pickle=False) as fixture:
        pixel_values = torch.from_numpy(fixture["pixel_values"][:1]).to(
            dtype=torch.float32
        )
        input_ids = torch.from_numpy(fixture["input_ids"][:1]).to(dtype=torch.int32)
        attention_mask = torch.from_numpy(
            fixture["attention_mask"][:1]
        ).to(dtype=torch.int32)

    if args.encoder in ("image", "both"):
        image_path = output_dir / "image_encoder_fp32.tflite"
        image_model = litert_torch.convert(
            ImageEncoder(model).eval(),
            (pixel_values,),
        )
        image_model.export(str(image_path))
        if image_path.stat().st_size == 0:
            raise RuntimeError(f"LiteRT produced an empty model: {image_path}")
        provenance_path = output_dir / "image_encoder_fp32.provenance.json"
        with provenance_path.open("x", encoding="utf-8") as file:
            json.dump(
                {
                    "encoder": "image",
                    "model_id": MODEL_ID,
                    "model_revision": args.model_revision,
                    "checkpoint_snapshot_sha256": snapshot_sha256_map(provenance),
                    "reference_sha256": reference_hash,
                    "model_sha256": sha256_file(image_path),
                },
                file,
                indent=2,
            )
        print(f"Exported {image_path} ({image_path.stat().st_size} bytes)")

    if args.encoder in ("text", "both"):
        text_path = output_dir / "text_encoder_fp32.tflite"
        text_model = litert_torch.convert(
            TextEncoder(model).eval(),
            (input_ids, attention_mask),
        )
        text_model.export(str(text_path))
        if text_path.stat().st_size == 0:
            raise RuntimeError(f"LiteRT produced an empty model: {text_path}")
        provenance_path = output_dir / "text_encoder_fp32.provenance.json"
        with provenance_path.open("x", encoding="utf-8") as file:
            json.dump(
                {
                    "encoder": "text",
                    "model_id": MODEL_ID,
                    "model_revision": args.model_revision,
                    "checkpoint_snapshot_sha256": snapshot_sha256_map(provenance),
                    "reference_sha256": reference_hash,
                    "model_sha256": sha256_file(text_path),
                },
                file,
                indent=2,
            )
        print(f"Exported {text_path} ({text_path.stat().st_size} bytes)")

    print("FP32 export complete; run compare.py before quantization.")


if __name__ == "__main__":
    main()
