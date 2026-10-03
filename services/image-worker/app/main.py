from __future__ import annotations

import base64
import hashlib
import io
import os
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import requests
import torch
import uvicorn
from fastapi import FastAPI, HTTPException
from PIL import Image, ImageOps
from pydantic import BaseModel, Field


class ImagePayload(BaseModel):
    imageUrl: str | None = None
    imageBase64: str | None = None
    localImagePath: str | None = None
    text: str | None = None
    textHint: str | None = None
    role: str | None = None
    productId: str | None = None
    styleId: str | None = None
    tags: dict[str, Any] = Field(default_factory=dict)


class ExtractSubjectResponse(BaseModel):
    strategy: str
    usedOriginalImage: bool
    confidence: float
    bboxPx: list[int] | None
    bboxNorm: list[float] | None
    imageWidth: int
    imageHeight: int
    croppedImageBase64: str
    contentType: str
    metadata: dict[str, Any]


class EmbeddingResponse(BaseModel):
    provider: str
    modelName: str
    dimension: int
    vector: list[float]
    vectorHash: str


class ExtractAndEmbedResponse(BaseModel):
    subject: ExtractSubjectResponse
    embedding: EmbeddingResponse


@dataclass
class SubjectCrop:
    image: Image.Image
    strategy: str
    used_original: bool
    confidence: float
    bbox_px: list[int] | None
    bbox_norm: list[float] | None
    metadata: dict[str, Any]


class ModelRegistry:
    def __init__(self) -> None:
        self.device = self._resolve_device()
        self.detector = None
        self.embedding_model = None
        self.embedding_preprocess = None
        self.embedding_tokenizer = None
        self.embedding_model_name = os.getenv("IMAGE_WORKER_EMBEDDING_MODEL", "ViT-B-32")
        self.embedding_pretrained = os.getenv(
            "IMAGE_WORKER_EMBEDDING_PRETRAINED",
            "laion2b_s34b_b79k",
        )

    def health(self) -> dict[str, Any]:
        return {
            "status": "ok",
            "service": "image-worker",
            "cudaAvailable": torch.cuda.is_available(),
            "device": str(self.device),
            "gpuName": torch.cuda.get_device_name(0) if torch.cuda.is_available() else None,
            "detectionModelLoaded": self.detector is not None,
            "embeddingModelLoaded": self.embedding_model is not None,
            "embeddingModel": self.model_name_for_api(),
            "embeddingDimension": int(os.getenv("IMAGE_WORKER_EMBEDDING_DIMENSION", "512")),
        }

    def model_name_for_api(self) -> str:
        return f"open_clip:{self.embedding_model_name}:{self.embedding_pretrained}"

    def detect_subject(self, image: Image.Image) -> SubjectCrop:
        detector = self._detector()
        original = ImageOps.exif_transpose(image).convert("RGB")
        width, height = original.size
        try:
            results = detector.predict(original, verbose=False, conf=self._det_conf(), device=str(self.device))
            boxes = []
            if results and getattr(results[0], "boxes", None) is not None:
                result_boxes = results[0].boxes
                xyxy = result_boxes.xyxy.detach().cpu().tolist()
                confs = result_boxes.conf.detach().cpu().tolist()
                for bbox, conf in zip(xyxy, confs):
                    x1, y1, x2, y2 = [float(v) for v in bbox]
                    area = max(0.0, x2 - x1) * max(0.0, y2 - y1)
                    boxes.append((conf * max(area, 1.0), conf, [x1, y1, x2, y2]))
            if boxes:
                _, confidence, bbox = max(boxes, key=lambda item: item[0])
                crop, bbox_px = self._crop_with_padding(original, bbox)
                return SubjectCrop(
                    image=self._square_pad(crop),
                    strategy="yolo_world_bbox_crop_v1",
                    used_original=False,
                    confidence=float(confidence),
                    bbox_px=bbox_px,
                    bbox_norm=[
                        round(bbox_px[0] / width, 6),
                        round(bbox_px[1] / height, 6),
                        round(bbox_px[2] / width, 6),
                        round(bbox_px[3] / height, 6),
                    ],
                    metadata={
                        "detectionModel": os.getenv("IMAGE_WORKER_DETECTION_MODEL", "yolov8s-world.pt"),
                        "classes": self._det_classes(),
                    },
                )
        except Exception as exc:  # fallback is explicit and observable
            return self._original_subject(original, f"detector_error:{type(exc).__name__}")

        return self._original_subject(original, "no_subject_detected")

    def embed_image(self, image: Image.Image) -> EmbeddingResponse:
        model, preprocess, _ = self._embedding()
        image_tensor = preprocess(ImageOps.exif_transpose(image).convert("RGB")).unsqueeze(0).to(self.device)
        with torch.inference_mode():
            features = model.encode_image(image_tensor)
            features = features / features.norm(dim=-1, keepdim=True)
        vector = [round(float(v), 8) for v in features.squeeze(0).detach().cpu().tolist()]
        return self._embedding_response(vector)

    def embed_text(self, text: str) -> EmbeddingResponse:
        model, _, tokenizer = self._embedding()
        tokens = tokenizer([text]).to(self.device)
        with torch.inference_mode():
            features = model.encode_text(tokens)
            features = features / features.norm(dim=-1, keepdim=True)
        vector = [round(float(v), 8) for v in features.squeeze(0).detach().cpu().tolist()]
        return self._embedding_response(vector)

    def _embedding_response(self, vector: list[float]) -> EmbeddingResponse:
        vector_hash = hashlib.sha256(str(vector).encode("utf-8")).hexdigest()
        return EmbeddingResponse(
            provider="local_gpu_worker",
            modelName=self.model_name_for_api(),
            dimension=len(vector),
            vector=vector,
            vectorHash=vector_hash,
        )

    def _resolve_device(self) -> torch.device:
        configured = os.getenv("IMAGE_WORKER_DEVICE", "auto")
        if configured == "auto":
            return torch.device("cuda" if torch.cuda.is_available() else "cpu")
        return torch.device(configured)

    def _detector(self):
        if self.detector is None:
            from ultralytics import YOLOWorld

            model_name = os.getenv("IMAGE_WORKER_DETECTION_MODEL", "yolov8s-world.pt")
            self.detector = YOLOWorld(model_name)
            self.detector.set_classes(self._det_classes())
        return self.detector

    def _embedding(self):
        if self.embedding_model is None:
            import open_clip

            model, _, preprocess = open_clip.create_model_and_transforms(
                self.embedding_model_name,
                pretrained=self.embedding_pretrained,
                device=self.device,
            )
            model.eval()
            self.embedding_model = model
            self.embedding_preprocess = preprocess
            self.embedding_tokenizer = open_clip.get_tokenizer(self.embedding_model_name)
        return self.embedding_model, self.embedding_preprocess, self.embedding_tokenizer

    def _det_classes(self) -> list[str]:
        raw = os.getenv(
            "IMAGE_WORKER_DETECTION_CLASSES",
            "shoe,sneaker,boot,sandal,camera,headphones,earphones,earbuds,headset,watch,smartwatch,cell phone,mobile phone,smartphone,laptop,computer,tablet,keyboard,computer keyboard,computer mouse,mouse,electronics,digital device",
        )
        return [item.strip() for item in raw.split(",") if item.strip()]

    def _det_conf(self) -> float:
        return float(os.getenv("IMAGE_WORKER_DETECTION_CONF", "0.08"))

    def _crop_with_padding(self, image: Image.Image, bbox: list[float]) -> tuple[Image.Image, list[int]]:
        width, height = image.size
        x1, y1, x2, y2 = bbox
        padding_ratio = float(os.getenv("IMAGE_WORKER_CROP_PADDING", "0.12"))
        pad = max(x2 - x1, y2 - y1) * padding_ratio
        left = max(0, int(x1 - pad))
        top = max(0, int(y1 - pad))
        right = min(width, int(x2 + pad))
        bottom = min(height, int(y2 + pad))
        return image.crop((left, top, right, bottom)), [left, top, right, bottom]

    def _square_pad(self, image: Image.Image) -> Image.Image:
        target = max(image.size)
        background = Image.new("RGB", (target, target), (245, 245, 245))
        offset = ((target - image.width) // 2, (target - image.height) // 2)
        background.paste(image, offset)
        return background

    def _original_subject(self, image: Image.Image, reason: str) -> SubjectCrop:
        return SubjectCrop(
            image=self._square_pad(image),
            strategy="original_image_fallback_v1",
            used_original=True,
            confidence=0.0,
            bbox_px=None,
            bbox_norm=None,
            metadata={"fallbackReason": reason},
        )


registry = ModelRegistry()
app = FastAPI(title="Shopping Assistant Local Image Worker", version="0.1.0")


@app.get("/v1/health")
def health() -> dict[str, Any]:
    return registry.health()


@app.post("/v1/images/extract-subject", response_model=ExtractSubjectResponse)
def extract_subject(payload: ImagePayload) -> ExtractSubjectResponse:
    image = load_image(payload)
    subject = registry.detect_subject(image)
    encoded = encode_jpeg_base64(subject.image)
    width, height = image.size
    return ExtractSubjectResponse(
        strategy=subject.strategy,
        usedOriginalImage=subject.used_original,
        confidence=round(subject.confidence, 6),
        bboxPx=subject.bbox_px,
        bboxNorm=subject.bbox_norm,
        imageWidth=width,
        imageHeight=height,
        croppedImageBase64=encoded,
        contentType="image/jpeg",
        metadata={
            **subject.metadata,
            "role": payload.role,
            "productId": payload.productId,
            "styleId": payload.styleId,
        },
    )


@app.post("/v1/images/embed", response_model=EmbeddingResponse)
def embed(payload: ImagePayload) -> EmbeddingResponse:
    if payload.imageUrl or payload.imageBase64 or payload.localImagePath:
        return registry.embed_image(load_image(payload))
    text = payload.text or payload.textHint
    if text and text.strip():
        return registry.embed_text(text.strip())
    raise HTTPException(status_code=400, detail="IMAGE_OR_TEXT_REQUIRED")


@app.post("/v1/images/extract-and-embed", response_model=ExtractAndEmbedResponse)
def extract_and_embed(payload: ImagePayload) -> ExtractAndEmbedResponse:
    subject = extract_subject(payload)
    embedding = registry.embed_image(decode_base64_image(subject.croppedImageBase64))
    return ExtractAndEmbedResponse(subject=subject, embedding=embedding)


def load_image(payload: ImagePayload) -> Image.Image:
    try:
        if payload.imageBase64:
            return decode_base64_image(payload.imageBase64)
        if payload.localImagePath:
            return Image.open(payload.localImagePath).convert("RGB")
        if payload.imageUrl:
            return load_image_from_url_or_path(payload.imageUrl)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"IMAGE_LOAD_FAILED:{type(exc).__name__}") from exc
    raise HTTPException(status_code=400, detail="IMAGE_REQUIRED")


def load_image_from_url_or_path(value: str) -> Image.Image:
    if value.startswith("file://"):
        return Image.open(value.replace("file://", "", 1)).convert("RGB")
    path = Path(value)
    if path.exists():
        return Image.open(path).convert("RGB")
    response = requests.get(value, timeout=30)
    response.raise_for_status()
    return Image.open(io.BytesIO(response.content)).convert("RGB")


def decode_base64_image(value: str) -> Image.Image:
    if "," in value and value.split(",", 1)[0].startswith("data:"):
        value = value.split(",", 1)[1]
    return Image.open(io.BytesIO(base64.b64decode(value))).convert("RGB")


def encode_jpeg_base64(image: Image.Image) -> str:
    buffer = io.BytesIO()
    image.convert("RGB").save(buffer, format="JPEG", quality=92, optimize=True)
    return base64.b64encode(buffer.getvalue()).decode("ascii")


if __name__ == "__main__":
    uvicorn.run(
        "app.main:app",
        host=os.getenv("IMAGE_WORKER_HOST", "127.0.0.1"),
        port=int(os.getenv("IMAGE_WORKER_PORT", "7800")),
        reload=os.getenv("IMAGE_WORKER_RELOAD", "false").lower() == "true",
    )
