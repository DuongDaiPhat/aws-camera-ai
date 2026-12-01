"""Integration test cho PoseEstimator voi model thuc te (smoke test)."""

from types import SimpleNamespace

import numpy as np
import pytest

from app.services.pose_estimator import PoseEstimator


def test_pose_estimator_blank_image() -> None:
    # Tao anh den 640x480
    blank = np.zeros((480, 640, 3), dtype=np.uint8)
    try:
        estimator = PoseEstimator.get_instance()
    except FileNotFoundError:
        pytest.skip("Pose model not available for smoke test")

    keypoints, geometry, pose_available, reason = estimator.estimate(
        image_bgr=blank,
        person_bbox={"x": 0.1, "y": 0.1, "width": 0.8, "height": 0.8},
    )

    # Anh den khong the tim thay pose
    assert pose_available is False
    assert reason == "NO_POSE"
    assert keypoints is None
    assert geometry is None


def test_pose_estimator_empty_image() -> None:
    empty = np.zeros((0, 0, 3), dtype=np.uint8)
    try:
        estimator = PoseEstimator.get_instance()
    except FileNotFoundError:
        pytest.skip("Pose model not available for smoke test")

    _, _, pose_available, reason = estimator.estimate(empty)
    assert pose_available is False
    assert reason == "EMPTY_IMAGE"


def test_assignment_rejects_neighbor_and_ambiguity_without_model() -> None:
    estimator = PoseEstimator.__new__(PoseEstimator)
    estimator._min_visibility = 0.6
    estimator._min_association_iou = 0.3
    pose = [
        SimpleNamespace(x=0.3 if i % 2 else 0.7, y=0.2 if i < 20 else 0.8, z=0, visibility=0.9)
        for i in range(33)
    ]
    bbox = {"x": 0.25, "y": 0.1, "width": 0.5, "height": 0.8}
    selected, _ = estimator._select_pose([pose], bbox, 640, 480, 640, 480, 0, 0)
    assert selected is not None
    neighbor = {"x": 0.01, "y": 0.1, "width": 0.1, "height": 0.8}
    selected, reason = estimator._select_pose([pose], neighbor, 640, 480, 640, 480, 0, 0)
    assert selected is None and reason == "POSE_ASSOCIATION_FAILED"
    for box in (bbox, None):
        selected, reason = estimator._select_pose([pose, pose], box, 640, 480, 640, 480, 0, 0)
        assert selected is None and reason == "AMBIGUOUS_POSE"
    pose[11].visibility = 0
    pose[12].visibility = 0
    selected, reason = estimator._select_pose([pose], bbox, 640, 480, 640, 480, 0, 0)
    assert selected is None and reason == "LOW_VISIBILITY"


def test_fallback_full_frame_uses_multi_pose_landmarker_and_matches_target_bbox() -> None:
    import threading

    estimator = PoseEstimator.__new__(PoseEstimator)
    estimator._min_visibility = 0.3
    estimator._min_association_iou = 0.3
    estimator._padding_ratio = 0.2
    estimator._infer_lock = threading.Lock()

    standing_left = [
        SimpleNamespace(
            x=0.15 if i % 2 == 0 else 0.25,
            y=0.2 if i < 20 else 0.8,
            z=0.0,
            visibility=0.95,
        )
        for i in range(33)
    ]
    fallen_right = [
        SimpleNamespace(
            x=0.60 if i in (11, 12) else 0.85,
            y=0.72 if i % 2 == 0 else 0.85,
            z=0.0,
            visibility=0.95,
        )
        for i in range(33)
    ]

    class FakeLandmarker:
        def __init__(self, poses: list) -> None:
            self._poses = poses

        def detect(self, _img):
            return SimpleNamespace(pose_landmarks=self._poses)

    # Crop ROI misses, full-frame fallback sees both poses and selects the fallen person matching target bbox
    estimator._landmarker = FakeLandmarker([])
    estimator._full_frame_landmarker = FakeLandmarker([standing_left, fallen_right])

    blank = np.zeros((480, 640, 3), dtype=np.uint8)
    target_bbox = {"x": 0.58, "y": 0.68, "width": 0.30, "height": 0.22}
    kps, geom, ok, reason = estimator.estimate(blank, person_bbox=target_bbox)

    assert ok is True
    assert reason == "NORMAL_POSTURE"
    assert kps is not None
    assert geom is not None
    assert kps[11].x == pytest.approx(0.60)


def test_pose_estimator_close_closes_both_landmarkers_and_handles_error() -> None:
    class FakeClosable:
        def __init__(self, should_fail: bool = False) -> None:
            self.closed = False
            self._should_fail = should_fail

        def close(self) -> None:
            self.closed = True
            if self._should_fail:
                raise RuntimeError("close failed")

    estimator = PoseEstimator.__new__(PoseEstimator)
    roi_lm = FakeClosable(should_fail=True)
    full_lm = FakeClosable(should_fail=False)
    estimator._landmarker = roi_lm
    estimator._full_frame_landmarker = full_lm

    estimator.close()

    assert roi_lm.closed is True
    assert full_lm.closed is True
