"""Unit tests cho router POST /pose/fall (US-16 / US-17 contract)."""

import io
from collections.abc import Generator
from unittest.mock import Mock

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from app.config import Settings, get_settings
from app.main import app
from app.routers import pose
from app.services.pose_estimator import PoseEstimator
from app.services.pose_geometry import PoseGeometry


def make_test_image_bytes(w: int = 100, h: int = 100) -> bytes:
    output = io.BytesIO()
    Image.new("RGB", (w, h), color=(128, 128, 128)).save(output, format="JPEG")
    return output.getvalue()


@pytest.fixture
def client_with_token(monkeypatch: pytest.MonkeyPatch) -> Generator[TestClient, None, None]:
    test_settings = Settings(ai_internal_token="secret-token-123", m2a_enabled=True)
    monkeypatch.setattr(pose, "get_settings", lambda: test_settings)
    app.dependency_overrides[get_settings] = lambda: test_settings
    yield TestClient(app)
    app.dependency_overrides.clear()


def test_evaluate_fall_auth_required(client_with_token: TestClient) -> None:
    img = make_test_image_bytes()
    data = {
        "trackId": "person-1",
        "cameraSlug": "cam-front",
        "frameTimestamp": "2026-10-11T12:00:00.000Z",
    }
    # Khong truyen token -> 401
    resp = client_with_token.post("/pose/fall", data=data, files={"image": ("frame.jpg", img)})
    assert resp.status_code == 401

    # Token sai -> 401
    resp_bad = client_with_token.post(
        "/pose/fall",
        data=data,
        files={"image": ("frame.jpg", img)},
        headers={"X-Internal-Token": "wrong-token"},
    )
    assert resp_bad.status_code == 401


def test_evaluate_fall_timestamp_validation(client_with_token: TestClient) -> None:
    img = make_test_image_bytes()
    headers = {"X-Internal-Token": "secret-token-123"}
    data = {
        "trackId": "person-1",
        "cameraSlug": "cam-front",
        "frameTimestamp": "invalid-timestamp",
    }
    resp = client_with_token.post(
        "/pose/fall", data=data, files={"image": ("frame.jpg", img)}, headers=headers
    )
    assert resp.status_code == 422


def test_evaluate_fall_bbox_validation(client_with_token: TestClient) -> None:
    img = make_test_image_bytes()
    headers = {"X-Internal-Token": "secret-token-123"}
    data = {
        "trackId": "person-1",
        "cameraSlug": "cam-front",
        "frameTimestamp": "2026-10-11T12:00:00.000Z",
        "personBoundingBox": "invalid-json",
    }
    resp = client_with_token.post(
        "/pose/fall", data=data, files={"image": ("frame.jpg", img)}, headers=headers
    )
    assert resp.status_code == 422


def test_evaluate_fall_corrupt_image(client_with_token: TestClient) -> None:
    headers = {"X-Internal-Token": "secret-token-123"}
    data = {
        "trackId": "person-1",
        "cameraSlug": "cam-front",
        "frameTimestamp": "2026-10-11T12:00:00.000Z",
    }
    resp = client_with_token.post(
        "/pose/fall",
        data=data,
        files={"image": ("frame.jpg", b"corrupted-data")},
        headers=headers,
    )
    assert resp.status_code == 200
    json_data = resp.json()
    assert json_data["error"] is not None
    assert json_data["error"]["code"] == "IMAGE_DECODE_FAILED"
    assert json_data["state"] == "MONITORING"


def test_evaluate_fall_success_flow(
    client_with_token: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    img = make_test_image_bytes(200, 200)
    headers = {"X-Internal-Token": "secret-token-123"}
    data = {
        "trackId": "person-1",
        "cameraSlug": "cam-front",
        "frameTimestamp": "2026-10-11T12:00:00.000Z",
        "frameId": "frame-001",
        "sourceSessionId": "session-abc",
        "personBoundingBox": '{"x": 0.1, "y": 0.1, "width": 0.5, "height": 0.8}',
        "inRestArea": "false",
    }

    mock_geom = PoseGeometry(
        torso_angle_deg=85.0,
        center_height=0.6,
        aspect_ratio=2.5,
        center_y_px=300.0,
        bbox_height_px=200.0,
        bbox_width_px=80.0,
        keypoints_detected=33,
    )

    mock_estimator = Mock(spec=PoseEstimator)
    mock_estimator.estimate.return_value = (
        [],
        mock_geom,
        True,
        "NORMAL_POSTURE",
    )
    monkeypatch.setattr(PoseEstimator, "get_instance", lambda: mock_estimator)

    resp = client_with_token.post(
        "/pose/fall", data=data, files={"image": ("frame.jpg", img)}, headers=headers
    )
    assert resp.status_code == 200
    result = resp.json()
    assert result["trackId"] == "person-1"
    assert result["cameraSlug"] == "cam-front"
    assert result["sourceSessionId"] == "session-abc"
    assert result["state"] == "MONITORING"
    assert result["torsoAngleDeg"] == 85.0
    assert result["poseAvailable"] is True
    assert result["error"] is None


def test_disabled_pose_does_not_call_estimator(
    client_with_token: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    pose.get_settings().m2a_enabled = False
    estimator = Mock()
    monkeypatch.setattr(PoseEstimator, "get_instance", estimator)
    response = client_with_token.post(
        "/pose/fall",
        data={
            "trackId": "disabled",
            "cameraSlug": "cam",
            "frameTimestamp": "2026-10-19T00:00:00Z",
        },
        files={"image": ("frame.jpg", make_test_image_bytes())},
        headers={"X-Internal-Token": "secret-token-123"},
    )
    assert response.status_code == 200
    assert response.json()["reason"] == "M2A_DISABLED"
    estimator.assert_not_called()


def test_nonfinite_bbox_is_rejected(client_with_token: TestClient) -> None:
    response = client_with_token.post(
        "/pose/fall",
        data={
            "trackId": "person",
            "cameraSlug": "cam",
            "frameTimestamp": "2026-10-19T00:00:00Z",
            "personBoundingBox": '{"x": NaN, "y": 0, "width": 0.5, "height": 0.5}',
        },
        files={"image": ("frame.jpg", make_test_image_bytes())},
        headers={"X-Internal-Token": "secret-token-123"},
    )
    assert response.status_code == 422


def test_evaluate_fall_waits_for_slot_and_returns_provider_unavailable_on_timeout(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import threading

    test_settings = Settings(
        ai_internal_token="secret-token-123",
        m2a_enabled=True,
        pose_acquire_timeout_seconds=0.05,
    )
    monkeypatch.setattr(pose, "get_settings", lambda: test_settings)
    app.dependency_overrides[get_settings] = lambda: test_settings
    busy_sem = threading.BoundedSemaphore(1)
    busy_sem.acquire()
    monkeypatch.setattr(pose, "inference_slots", busy_sem)
    try:
        client = TestClient(app)
        resp = client.post(
            "/pose/fall",
            data={
                "trackId": "person-1",
                "cameraSlug": "cam-front",
                "frameTimestamp": "2026-10-11T12:00:00.000Z",
            },
            files={"image": ("frame.jpg", make_test_image_bytes())},
            headers={"X-Internal-Token": "secret-token-123"},
        )
        assert resp.status_code == 200
        body = resp.json()
        assert body["poseAvailable"] is False
        assert body["error"]["code"] == "PROVIDER_UNAVAILABLE"
    finally:
        busy_sem.release()
        app.dependency_overrides.clear()


def test_evaluate_fall_bbox_non_object_oversize_pixels_model_missing_and_sweep(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.services.pose_estimator import PoseEstimator

    # Oversize pixel check (pose_max_image_pixels=100 vs 200x200=40000 -> 413)
    test_settings = Settings(
        ai_internal_token="secret-token-123",
        m2a_enabled=True,
        pose_max_image_pixels=100,
    )
    monkeypatch.setattr(pose, "get_settings", lambda: test_settings)
    app.dependency_overrides[get_settings] = lambda: test_settings
    client = TestClient(app)
    try:
        # 1. Non-object bbox JSON -> 422
        resp_arr = client.post(
            "/pose/fall",
            data={
                "trackId": "p1",
                "cameraSlug": "cam-front",
                "frameTimestamp": "2026-10-11T12:00:00Z",
                "personBoundingBox": "[1, 2]",
            },
            files={"image": ("frame.jpg", make_test_image_bytes())},
            headers={"X-Internal-Token": "secret-token-123"},
        )
        assert resp_arr.status_code == 422

        # 2. Naive ISO timestamp missing tzinfo -> normalized cleanly or rejected? Check _parse_timestamp numeric vs bad
        resp_naive = client.post(
            "/pose/fall",
            data={
                "trackId": "p1",
                "cameraSlug": "cam-front",
                "frameTimestamp": "2026-10-11T12:00:00",
            },
            files={"image": ("frame.jpg", make_test_image_bytes())},
            headers={"X-Internal-Token": "secret-token-123"},
        )
        assert resp_naive.status_code == 413

        # 3. Missing model -> 200 MODEL_NOT_LOADED without bbox
        ok_pixel_settings = Settings(
            ai_internal_token="secret-token-123",
            m2a_enabled=True,
            pose_max_image_pixels=2_000_000,
        )
        monkeypatch.setattr(pose, "get_settings", lambda: ok_pixel_settings)
        app.dependency_overrides[get_settings] = lambda: ok_pixel_settings
        monkeypatch.setattr(
            PoseEstimator,
            "get_instance",
            staticmethod(lambda: (_ for _ in ()).throw(FileNotFoundError("pose.task missing"))),
        )
        pose._last_sweep_at = 0.0
        resp_nomodel = client.post(
            "/pose/fall",
            data={
                "trackId": "p1",
                "cameraSlug": "cam-front",
                "frameTimestamp": "2026-10-11T12:00:00.000Z",
            },
            files={"image": ("frame.jpg", make_test_image_bytes())},
            headers={"X-Internal-Token": "secret-token-123"},
        )
        assert resp_nomodel.status_code == 200
        assert resp_nomodel.json()["error"]["code"] == "MODEL_NOT_LOADED"
    finally:
        app.dependency_overrides.clear()
