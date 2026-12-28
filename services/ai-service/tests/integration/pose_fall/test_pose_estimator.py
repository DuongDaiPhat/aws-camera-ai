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


def test_pose_estimator_init_singleton_and_crop_edge_cases(
    tmp_path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from app.services import pose_estimator as pe

    with pytest.raises(FileNotFoundError):
        PoseEstimator(model_path=tmp_path / "missing_pose.task")

    fake_model = tmp_path / "pose_landmarker_lite.task"
    fake_model.write_bytes(b"fake-tflite")

    class FakeLandmarker:
        def __init__(self) -> None:
            self.closed = False

        def detect(self, _img):
            return SimpleNamespace(pose_landmarks=[])

        def close(self) -> None:
            self.closed = True

    created: list[FakeLandmarker] = []

    def fake_create(_options):
        lm = FakeLandmarker()
        created.append(lm)
        return lm

    monkeypatch.setattr(pe.vision.PoseLandmarker, "create_from_options", staticmethod(fake_create))
    PoseEstimator.reset_instance()
    try:
        from app.config import get_settings

        monkeypatch.setenv("POSE_MODEL_PATH", str(fake_model))
        get_settings.cache_clear()
        inst = PoseEstimator.get_instance()
        assert inst is PoseEstimator.get_instance()
        assert len(created) == 2

        blank = np.zeros((100, 100, 3), dtype=np.uint8)
        # None bbox uses full image dimensions cleanly
        assert inst._crop_roi(blank, None, 100, 100)[1:] == (100, 100, 0, 0, 1.0, 1.0)
        # Degenerate zero-width bbox returns DEGENERATE_BBOX
        _, _, ok, reason = inst.estimate(
            blank, person_bbox={"x": 0.5, "y": 0.5, "width": 0.0, "height": 0.0}
        )
        assert ok is False and reason == "DEGENERATE_BBOX"
    finally:
        PoseEstimator.reset_instance()
        monkeypatch.delenv("POSE_MODEL_PATH", raising=False)
        get_settings.cache_clear()


def test_pose_estimator_select_and_estimate_geometry_branches() -> None:
    import threading

    estimator = PoseEstimator.__new__(PoseEstimator)
    estimator._min_visibility = 0.6
    estimator._min_association_iou = 0.3
    estimator._padding_ratio = 0.1
    estimator._infer_lock = threading.Lock()

    short_pose = [SimpleNamespace(x=0.5, y=0.5, z=0.0, visibility=0.9) for _ in range(10)]
    selected, reason = estimator._select_pose([short_pose], None, 100, 100, 100, 100, 0, 0)
    assert selected is None and reason == "INCOMPLETE_KEYPOINTS"

    nan_pose = [SimpleNamespace(x=0.5, y=0.5, z=0.0, visibility=0.9) for _ in range(33)]
    nan_pose[11].visibility = float("nan")
    selected, reason = estimator._select_pose([nan_pose], None, 100, 100, 100, 100, 0, 0)
    assert selected is None and reason == "LOW_VISIBILITY"

    valid_roi_standing = [
        SimpleNamespace(
            x=0.1 if i % 2 == 0 else 0.9, y=0.1 if i < 20 else 0.9, z=0.0, visibility=0.95
        )
        for i in range(33)
    ]
    valid_full_standing = [
        SimpleNamespace(
            x=0.3 if i % 2 == 0 else 0.7, y=0.1 if i < 20 else 0.9, z=0.0, visibility=0.95
        )
        for i in range(33)
    ]
    degenerate_pose = [SimpleNamespace(x=0.5, y=0.5, z=0.0, visibility=0.95) for _ in range(33)]

    class FakeLandmarker:
        def __init__(self, poses):
            self._poses = poses

        def detect(self, _img):
            return SimpleNamespace(pose_landmarks=self._poses)

    blank = np.zeros((200, 200, 3), dtype=np.uint8)
    # 1. Valid ROI estimation succeeds directly
    estimator._landmarker = FakeLandmarker([valid_roi_standing])
    estimator._full_frame_landmarker = FakeLandmarker([])
    kps, geom, ok, reason = estimator.estimate(
        blank, person_bbox={"x": 0.2, "y": 0.1, "width": 0.6, "height": 0.8}
    )
    assert ok is True and reason == "NORMAL_POSTURE" and kps is not None and geom is not None

    # 2. ROI yields degenerate geometry -> fallback full-frame recovers valid pose
    degenerate_roi = [
        SimpleNamespace(x=0.1 if i % 2 == 0 else 0.9, y=0.5, z=0.0, visibility=0.95)
        for i in range(33)
    ]
    estimator._landmarker = FakeLandmarker([degenerate_roi])
    estimator._full_frame_landmarker = FakeLandmarker([valid_full_standing])
    kps, geom, ok, reason = estimator.estimate(
        blank, person_bbox={"x": 0.3, "y": 0.1, "width": 0.4, "height": 0.8}
    )
    assert ok is True and reason == "NORMAL_POSTURE" and geom is not None

    # 3. ROI yields degenerate geometry with full frame & empty fallback -> LOW_VISIBILITY
    estimator._landmarker = FakeLandmarker([degenerate_pose])
    estimator._full_frame_landmarker = FakeLandmarker([degenerate_pose])
    kps, geom, ok, reason = estimator.estimate(blank, person_bbox=None)
    assert ok is False and reason == "LOW_VISIBILITY" and kps is not None and geom is None
    assert (
        estimator._fallback_full_frame(
            blank, 200, 200, 1.0, 1.0, {"x": 0.0, "y": 0.0, "width": 1.0, "height": 1.0}
        )
        is None
    )


def test_select_pose_scales_z_by_crop_width_and_guards_nonfinite() -> None:
    """Bug 1a: z duoc quy doi theo crop_w/img_w, full-frame giu 1.0, non-finite z giu NaN de fallback 2D."""
    import math

    from app.services.pose_geometry import calculate_pose_geometry

    estimator = PoseEstimator.__new__(PoseEstimator)
    estimator._min_visibility = 0.3
    estimator._min_association_iou = 0.3

    img_w, img_h = 1920, 1080
    crop_w, crop_h = 200, 600
    x_min, y_min = 500, 200

    def make_standing_pose(shoulder_z: float, hip_z: float) -> list[SimpleNamespace]:
        landmarks = [
            SimpleNamespace(
                x=0.1 if i % 2 == 0 else 0.9, y=0.05 if i < 20 else 0.95, z=0.0, visibility=0.95
            )
            for i in range(33)
        ]
        landmarks[11] = SimpleNamespace(x=0.4, y=0.2, z=shoulder_z, visibility=0.95)
        landmarks[12] = SimpleNamespace(x=0.6, y=0.2, z=shoulder_z, visibility=0.95)
        landmarks[23] = SimpleNamespace(x=0.4, y=0.7, z=hip_z, visibility=0.95)
        landmarks[24] = SimpleNamespace(x=0.6, y=0.7, z=hip_z, visibility=0.95)
        return landmarks

    bbox = {
        "x": x_min / img_w,
        "y": y_min / img_h,
        "width": crop_w / img_w,
        "height": crop_h / img_h,
    }

    # 1. Small crop scales z by crop_w / img_w (prevents img_w / crop_w inflation)
    pose_small_crop = make_standing_pose(shoulder_z=-0.35, hip_z=0.0)
    kps_crop, reason_crop = estimator._select_pose(
        [pose_small_crop], bbox, img_w, img_h, crop_w, crop_h, x_min, y_min
    )
    assert kps_crop is not None and reason_crop == "NORMAL_POSTURE"
    assert kps_crop[11].z == pytest.approx(-0.35 * (crop_w / img_w))
    assert kps_crop[23].z == pytest.approx(0.0)

    geom_crop = calculate_pose_geometry(
        keypoints=kps_crop,
        image_width=img_w,
        image_height=img_h,
        bbox_width=bbox["width"],
        bbox_height=bbox["height"],
        min_visibility=0.3,
    )
    assert geom_crop is not None
    # vy = 0.5 * 600 = 300px, vz = 0.35 * 200 = 70px -> ~76.87 deg (NOT ~24.06 deg from unscaled z)
    assert geom_crop.torso_angle_3d_deg == pytest.approx(76.87, abs=0.05)
    assert geom_crop.torso_angle_3d_deg > 60.0

    # 2. Full-frame path (crop_w == img_w) keeps z scale factor 1.0
    pose_full = make_standing_pose(shoulder_z=-0.35, hip_z=0.0)
    full_bbox = {"x": 0.0, "y": 0.0, "width": 1.0, "height": 1.0}
    kps_full, reason_full = estimator._select_pose(
        [pose_full], full_bbox, img_w, img_h, img_w, img_h, 0, 0
    )
    assert kps_full is not None and reason_full == "NORMAL_POSTURE"
    assert kps_full[11].z == pytest.approx(-0.35)

    # 3. Non-finite lm.z stays NaN so calculate_pose_geometry falls back to 2D torso angle
    for bad_z in (float("nan"), float("inf"), float("-inf")):
        pose_bad_z = make_standing_pose(shoulder_z=bad_z, hip_z=-0.35)
        pose_bad_z[12].z = bad_z
        kps_bad, reason_bad = estimator._select_pose(
            [pose_bad_z], full_bbox, img_w, img_h, img_w, img_h, 0, 0
        )
        assert kps_bad is not None and reason_bad == "NORMAL_POSTURE"
        assert math.isnan(kps_bad[11].z)
        assert math.isnan(kps_bad[12].z)

        geom_bad = calculate_pose_geometry(
            keypoints=kps_bad,
            image_width=img_w,
            image_height=img_h,
            bbox_width=full_bbox["width"],
            bbox_height=full_bbox["height"],
            min_visibility=0.3,
        )
        assert geom_bad is not None
        assert geom_bad.torso_angle_3d_deg == pytest.approx(round(geom_bad.torso_angle_deg, 2))
        assert geom_bad.torso_angle_3d_deg > 80.0


def test_select_pose_containment_accepts_occluded_axial_torso_and_rejects_tiny_background() -> None:
    """Guarded containment rescues upper-torso axial poses (IoU 0.12..0.29) while rejecting tiny/outside poses."""
    estimator = PoseEstimator.__new__(PoseEstimator)
    estimator._min_visibility = 0.3
    estimator._min_association_iou = 0.3

    person_bbox = {"x": 0.30, "y": 0.10, "width": 0.30, "height": 0.70}  # area = 0.21

    def make_pose(x1: float, y1: float, x2: float, y2: float) -> list[SimpleNamespace]:
        lms = [
            SimpleNamespace(x=(x1 + x2) / 2, y=(y1 + y2) / 2, z=0.0, visibility=0.1)
            for _ in range(33)
        ]
        lms[11] = SimpleNamespace(x=x1, y=y1, z=0.0, visibility=0.95)
        lms[12] = SimpleNamespace(x=x2, y=y1, z=0.0, visibility=0.95)
        lms[23] = SimpleNamespace(x=x1, y=y2, z=0.0, visibility=0.95)
        lms[24] = SimpleNamespace(x=x2, y=y2, z=0.0, visibility=0.95)
        return lms

    # 1. Occluded lower body during front-facing axial fall: upper torso fully inside bbox,
    #    pose_area = 0.18 * 0.25 = 0.045 -> IoU = 0.045 / 0.21 = 0.214 (< 0.30, >= 0.12), containment = 1.0
    occluded_axial = make_pose(0.36, 0.20, 0.54, 0.45)
    selected, reason = estimator._select_pose(
        [occluded_axial], person_bbox, 1920, 1080, 1920, 1080, 0, 0
    )
    assert selected is not None and reason == "NORMAL_POSTURE"

    # 2. Tiny background person inside large foreground bbox:
    #    pose_area = 0.06 * 0.10 = 0.006 -> IoU = 0.006 / 0.21 = 0.028 (< 0.12) -> MUST reject
    tiny_bg = make_pose(0.42, 0.25, 0.48, 0.35)
    selected_tiny, reason_tiny = estimator._select_pose(
        [tiny_bg], person_bbox, 1920, 1080, 1920, 1080, 0, 0
    )
    assert selected_tiny is None and reason_tiny == "POSE_ASSOCIATION_FAILED"

    # 3. Neighbor person overlapping edge with torso center outside bbox -> MUST reject
    edge_neighbor = make_pose(0.55, 0.20, 0.80, 0.50)
    selected_edge, reason_edge = estimator._select_pose(
        [edge_neighbor], person_bbox, 1920, 1080, 1920, 1080, 0, 0
    )
    assert selected_edge is None and reason_edge == "POSE_ASSOCIATION_FAILED"
