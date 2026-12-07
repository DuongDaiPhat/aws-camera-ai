"""Tests for Stage-2 local ONNX context classifier (`FireVerifier`) and FireService integration."""

from datetime import UTC, datetime, timedelta
from io import BytesIO
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import pytest
from PIL import Image

from app.config import Settings
from app.models.fire import FireBoundingBox, FireDetection, FireFrame
from app.services.fire_detector import FireDetectorError
from app.services.fire_service import FireService
from app.services.fire_verifier import (
    VERIFIER_INPUT_SIZE,
    FireVerifier,
    extract_context_crop,
    preprocess_crop,
    softmax_fire_probability,
)


def _sample_image(width: int = 320, height: int = 240) -> np.ndarray:
    rng = np.random.default_rng(7)
    return rng.integers(0, 255, size=(height, width, 3), dtype=np.uint8)


def _sample_jpeg(width: int = 160, height: int = 120) -> bytes:
    stream = BytesIO()
    Image.new("RGB", (width, height), color=(220, 100, 40)).save(stream, format="JPEG")
    return stream.getvalue()


def test_context_crop_expands_and_pads_near_frame_edge() -> None:
    image = _sample_image(320, 240)
    corner_box = FireBoundingBox(x=0.0, y=0.0, width=0.05, height=0.05)
    crop = extract_context_crop(image, corner_box, context_scale=2.5)
    assert crop.shape == (VERIFIER_INPUT_SIZE, VERIFIER_INPUT_SIZE, 3)
    assert crop.dtype == np.uint8
    tensor = preprocess_crop(crop)
    assert tensor.shape == (1, 3, VERIFIER_INPUT_SIZE, VERIFIER_INPUT_SIZE)
    assert tensor.dtype == np.float32
    assert np.isfinite(tensor).all()


def test_softmax_fire_probability_handles_valid_and_invalid_logits() -> None:
    high_fire = softmax_fire_probability(np.array([[-2.0, 2.0]], dtype=np.float32))
    low_fire = softmax_fire_probability(np.array([[2.0, -2.0]], dtype=np.float32))
    assert high_fire > 0.95
    assert low_fire < 0.05
    with pytest.raises(ValueError, match="Invalid fire verifier output"):
        softmax_fire_probability(np.array([[1.0, 2.0, 3.0]], dtype=np.float32))
    with pytest.raises(ValueError, match="Invalid fire verifier output"):
        softmax_fire_probability(np.array([[float("nan"), 1.0]], dtype=np.float32))


def test_verifier_selectively_suppresses_non_fire_box_and_keeps_real_fire(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    settings = Settings(
        _env_file=None,
        fire_verifier_enabled=True,
        fire_confidence_threshold=0.50,
        fire_verifier_confidence_threshold=0.55,
    )
    verifier = FireVerifier(settings)
    phone_box = FireBoundingBox(x=0.6, y=0.4, width=0.1, height=0.15)
    flame_box = FireBoundingBox(x=0.1, y=0.3, width=0.1, height=0.15)
    detections = [
        FireDetection(label="fire", confidence=0.76, bounding_box=phone_box),
        FireDetection(label="fire", confidence=0.72, bounding_box=flame_box),
    ]
    scores = {phone_box.x: 0.12, flame_box.x: 0.91}
    monkeypatch.setattr(verifier, "score_box", lambda _img, box: scores[box.x])

    filtered = verifier.filter_detections(_sample_image(), detections)
    assert len(filtered) == 1
    assert filtered[0].bounding_box == flame_box


def test_verifier_checksum_enforced_and_fail_open_vs_fail_closed(tmp_path: Path) -> None:
    bad_model = tmp_path / "bad.onnx"
    bad_model.write_bytes(b"corrupt")
    box = FireBoundingBox(x=0.2, y=0.2, width=0.2, height=0.2)
    det = [FireDetection(label="fire", confidence=0.76, bounding_box=box)]

    open_verifier = FireVerifier(
        Settings(
            _env_file=None,
            fire_verifier_enabled=True,
            fire_verifier_model_path=str(bad_model),
            fire_verifier_model_sha256="0" * 64,
            fire_verifier_fail_open=True,
        )
    )
    assert open_verifier.filter_detections(_sample_image(), det) == det

    closed_verifier = FireVerifier(
        Settings(
            _env_file=None,
            fire_verifier_enabled=True,
            fire_verifier_model_path=str(bad_model),
            fire_verifier_model_sha256="0" * 64,
            fire_verifier_fail_open=False,
        )
    )
    with pytest.raises(FireDetectorError) as error:
        closed_verifier.filter_detections(_sample_image(), det)
    assert error.value.code == "MODEL_NOT_LOADED"


def test_fire_service_suppresses_false_alarm_before_tracker(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    settings = Settings(
        _env_file=None,
        m3_enabled=True,
        fire_verifier_enabled=True,
        fire_verifier_confidence_threshold=0.60,
    )
    service = FireService(settings)
    phone_det = FireDetection(
        label="fire",
        confidence=0.76,
        bounding_box=FireBoundingBox(x=0.5, y=0.5, width=0.1, height=0.15),
    )
    monkeypatch.setattr(service.detector, "detect_image", lambda _img: [phone_det])
    session = SimpleNamespace(
        get_inputs=lambda: [SimpleNamespace(name="image")],
        run=lambda _out, _inp: [np.array([[3.0, -3.0]], dtype=np.float32)],
    )
    monkeypatch.setattr(service.verifier, "_load", lambda: session)

    frame = FireFrame(
        camera_slug="cam-1",
        source_session_id="sess-1",
        frame_id="frame-1",
        observed_at=datetime.now(UTC),
    )
    response = service.process(frame, _sample_jpeg())
    assert not response.confirmed
    assert response.reason == "NEGATIVE"
    assert response.detections == []
    assert response.max_confidence is None


def test_model_manifest_registers_stage2_fire_verifier_metadata() -> None:
    import json

    manifest_path = Path(__file__).resolve().parents[1] / "model-manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    verifier = manifest["fire"]["verifier"]
    assert verifier["filename"] == "fire-verifier-mobilenetv3-v1.onnx"
    assert verifier["inputShape"] == [1, 3, VERIFIER_INPUT_SIZE, VERIFIER_INPUT_SIZE]
    assert verifier["outputShape"] == [1, 2]
    assert verifier["sizeBytes"] > 0
    sha256 = verifier["sha256"]
    assert len(sha256) == 64 and all(ch in "0123456789abcdef" for ch in sha256)


def test_verifier_load_validation_branches_and_crop_edge(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import hashlib

    from app.services import fire_verifier as fv

    # Empty image crop fallback
    empty_crop = extract_context_crop(
        np.zeros((0, 0, 3), dtype=np.uint8),
        FireBoundingBox(x=0.1, y=0.1, width=0.2, height=0.2),
    )
    assert empty_crop.shape == (VERIFIER_INPUT_SIZE, VERIFIER_INPUT_SIZE, 3)

    # Invalid SHA-256 format rejected
    v_bad_sha = FireVerifier(
        Settings(_env_file=None, fire_verifier_enabled=True, fire_verifier_model_sha256="short")
    )
    assert v_bad_sha.is_loaded is False
    with pytest.raises(FireDetectorError) as err:
        v_bad_sha._load()
    assert err.value.code == "MODEL_NOT_LOADED"

    model_file = tmp_path / "verifier.onnx"
    model_file.write_bytes(b"verifier-bytes")
    digest = hashlib.sha256(b"verifier-bytes").hexdigest()

    def make_session(
        in_count=1,
        out_count=1,
        in_shape=None,
        out_shape=None,
        in_type="tensor(float)",
        out_type="tensor(float)",
        run_fn=None,
    ):
        in_shape = (
            [1, 3, VERIFIER_INPUT_SIZE, VERIFIER_INPUT_SIZE] if in_shape is None else in_shape
        )
        out_shape = [1, 2] if out_shape is None else out_shape
        return SimpleNamespace(
            get_inputs=lambda: [
                SimpleNamespace(name="x", shape=in_shape, type=in_type) for _ in range(in_count)
            ],
            get_outputs=lambda: [
                SimpleNamespace(name="y", shape=out_shape, type=out_type) for _ in range(out_count)
            ],
            run=run_fn or (lambda _o, _i: [np.array([[-3.0, 3.0]], dtype=np.float32)]),
        )

    for bad_sess in [
        make_session(in_count=2),
        make_session(in_shape=[1, 3, 128, 128]),
        make_session(out_shape=[1, 3]),
        make_session(out_type="tensor(int32)"),
    ]:
        monkeypatch.setattr(fv.ort, "InferenceSession", lambda *a, _s=bad_sess, **kw: _s)
        v = FireVerifier(
            Settings(
                _env_file=None,
                fire_verifier_enabled=True,
                fire_verifier_model_path=str(model_file),
                fire_verifier_model_sha256=digest,
            )
        )
        with pytest.raises(FireDetectorError):
            v._load()

    # Valid load + cached _load() + non-fire & below-threshold pass-through + score_box error
    valid_sess = make_session(
        run_fn=lambda _o, _i: (_ for _ in ()).throw(RuntimeError("ort crash"))
    )
    monkeypatch.setattr(fv.ort, "InferenceSession", lambda *a, **kw: valid_sess)
    v_ok = FireVerifier(
        Settings(
            _env_file=None,
            fire_verifier_enabled=True,
            fire_verifier_model_path=str(model_file),
            fire_verifier_model_sha256=digest,
        )
    )
    assert v_ok._load() is valid_sess
    assert v_ok.is_loaded is True
    assert v_ok._load() is valid_sess  # cached path

    with pytest.raises(FireDetectorError) as inf_err:
        v_ok.score_box(_sample_image(), FireBoundingBox(x=0.2, y=0.2, width=0.2, height=0.2))
    assert inf_err.value.code == "FIRE_INFERENCE_FAILED"

    low_fire = FireDetection(
        label="fire",
        confidence=0.2,
        bounding_box=FireBoundingBox(x=0.2, y=0.2, width=0.2, height=0.2),
    )
    assert v_ok.filter_detections(_sample_image(), [low_fire]) == [low_fire]
    assert v_ok.filter_detections(None, [low_fire]) == [low_fire]


def test_fire_service_disabled_capacity_timeout_oversize_and_confirmed(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.services.fire_detector import FireImageTooLargeError

    frame = FireFrame(
        camera_slug="cam-svc", source_session_id="s1", frame_id="f1", observed_at=datetime.now(UTC)
    )

    # 1. m3_enabled=False -> MODEL_NOT_LOADED
    disabled_svc = FireService(Settings(_env_file=None, m3_enabled=False))
    res_disabled = disabled_svc.process(frame, _sample_jpeg())
    assert res_disabled.error is not None and res_disabled.error.code == "MODEL_NOT_LOADED"

    # 2. Capacity exhausted -> PROVIDER_UNAVAILABLE
    busy_svc = FireService(
        Settings(_env_file=None, m3_enabled=True, fire_max_concurrent_requests=1)
    )
    busy_svc.slots.acquire(blocking=False)
    try:
        res_busy = busy_svc.process(frame, _sample_jpeg())
        assert res_busy.error is not None and res_busy.error.code == "PROVIDER_UNAVAILABLE"
    finally:
        busy_svc.slots.release()

    # 3. Request deadline exceeded -> TIMEOUT + FireImageTooLargeError re-raises and resets tracker
    svc = FireService(Settings(_env_file=None, m3_enabled=True, fire_request_timeout_ms=1))
    monkeypatch.setattr(
        svc.detector, "detect", lambda _d: (_ for _ in ()).throw(FireImageTooLargeError("too big"))
    )
    with pytest.raises(FireImageTooLargeError):
        svc.process(frame, _sample_jpeg())

    def slow_detect(_d):
        import time

        time.sleep(0.02)
        return []

    monkeypatch.setattr(svc.detector, "detect", slow_detect)
    res_timeout = svc.process(frame, _sample_jpeg())
    assert res_timeout.error is not None and res_timeout.error.code == "TIMEOUT"

    # 4. Successful 3-frame confirmation logs CONFIRMED
    ok_svc = FireService(Settings(_env_file=None, m3_enabled=True))
    monkeypatch.setattr(
        ok_svc.detector,
        "detect",
        lambda _d: [
            FireDetection(
                label="fire",
                confidence=0.92,
                bounding_box=FireBoundingBox(x=0.2, y=0.2, width=0.2, height=0.2),
            )
        ],
    )
    base_t = datetime.now(UTC)
    last_res = None
    for i in range(3):
        f_i = FireFrame(
            camera_slug="cam-ok",
            source_session_id="s1",
            frame_id=f"f-{i}",
            observed_at=base_t + timedelta(milliseconds=(i - 2) * 100),
        )
        last_res = ok_svc.process(f_i, _sample_jpeg())
    assert last_res is not None and last_res.confirmed is True
