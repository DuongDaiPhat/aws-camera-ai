"""API nội bộ US-09, token bắt buộc và giới hạn xử lý đồng thời."""

import secrets
from functools import lru_cache
from threading import BoundedSemaphore
from uuid import UUID

from fastapi import APIRouter, Depends, File, Form, Header, HTTPException, UploadFile
from starlette.concurrency import run_in_threadpool

from app.config import get_settings
from app.models.face import (
    EmbedResponse,
    FaceAssessResponse,
    MatchResponse,
    SyncRequest,
    SyncResponse,
)
from app.services.face_collection import FaceCollection
from app.services.face_embedder import FaceEmbedder
from app.services.face_matcher import FaceMatcher
from app.services.face_quality import FaceQualityAssessor


def authenticate(x_internal_token: str = Header(default="")) -> None:
    expected = get_settings().ai_internal_token
    if not expected or not secrets.compare_digest(expected, x_internal_token):
        raise HTTPException(status_code=401, detail="UNAUTHORIZED")


router = APIRouter(prefix="/face", dependencies=[Depends(authenticate)])
collection = FaceCollection()


@lru_cache
def get_embedder() -> FaceEmbedder:
    return FaceEmbedder(get_settings())


@lru_cache
def get_matcher() -> FaceMatcher:
    return FaceMatcher(get_embedder(), collection)


@lru_cache
def get_quality_assessor() -> FaceQualityAssessor:
    return FaceQualityAssessor(get_settings())


@lru_cache
def get_slots() -> BoundedSemaphore:
    return BoundedSemaphore(get_settings().face_max_concurrent)


async def _acquire_slot(slots: BoundedSemaphore, timeout: float) -> bool:
    if timeout <= 0:
        return slots.acquire(blocking=False)
    return await run_in_threadpool(slots.acquire, True, timeout)


@router.post("/assess", response_model=FaceAssessResponse)
async def assess_face(
    image: UploadFile = File(...),  # noqa: B008
    include_embedding: bool = Form(default=True, alias="includeEmbedding"),  # noqa: B008
) -> FaceAssessResponse:
    slots = get_slots()
    if not await _acquire_slot(slots, get_settings().face_acquire_timeout_seconds):
        await image.close()
        raise HTTPException(status_code=503, detail="PROVIDER_UNAVAILABLE")
    try:
        data = await image.read(get_settings().face_max_image_bytes + 1)
        return await run_in_threadpool(get_quality_assessor().assess, data, include_embedding)
    finally:
        await image.close()
        slots.release()


@router.post("/embed", response_model=EmbedResponse)
async def embed_face(
    image: UploadFile = File(...),  # noqa: B008
    selected_face_index: int | None = Form(default=None, alias="selectedFaceIndex"),  # noqa: B008
) -> EmbedResponse:
    slots = get_slots()
    if not await _acquire_slot(slots, get_settings().face_acquire_timeout_seconds):
        await image.close()
        raise HTTPException(status_code=503, detail="PROVIDER_UNAVAILABLE")
    try:
        data = await image.read(get_settings().face_max_image_bytes + 1)
        return await run_in_threadpool(get_embedder().embed, data, selected_face_index)
    finally:
        await image.close()
        slots.release()


@router.post("/match", response_model=MatchResponse)
async def match_face(
    image: UploadFile = File(...),  # noqa: B008
    request_id: UUID = Form(alias="requestId"),  # noqa: B008
    owner_scope_id: UUID = Form(alias="ownerScopeId"),  # noqa: B008
    collection_version: int = Form(alias="collectionVersion"),  # noqa: B008
    threshold: float | None = Form(default=None, ge=0, le=1),  # noqa: B008
) -> MatchResponse:
    slots = get_slots()
    if not await _acquire_slot(slots, get_settings().face_acquire_timeout_seconds):
        await image.close()
        raise HTTPException(status_code=503, detail="PROVIDER_UNAVAILABLE")
    try:
        data = await image.read(get_settings().face_max_image_bytes + 1)
        return await run_in_threadpool(
            get_matcher().match, data, request_id, owner_scope_id, collection_version, threshold
        )
    finally:
        await image.close()
        slots.release()


@router.post("/collection/sync", response_model=SyncResponse)
def sync_collection(request: SyncRequest) -> SyncResponse:
    expected_dim = get_embedder().expected_embedding_dim()
    if (
        request.model_version != get_settings().face_model_version
        or request.embedding_dim != expected_dim
    ):
        raise HTTPException(status_code=422, detail="MODEL_DIMENSION_MISMATCH")
    try:
        return collection.sync(request)
    except ValueError as error:
        raise HTTPException(status_code=422, detail="INVALID_EMBEDDING") from error
    except RuntimeError as error:
        raise HTTPException(status_code=409, detail="COLLECTION_VERSION_CONFLICT") from error
