"""Unit tests cho FallTracker state machine (AC16-1, AC16-2, AC16-3, AC17-1..3)."""

from datetime import UTC, datetime, timedelta

import pytest

from app.services.fall_tracker import FallTracker
from app.services.fall_tracker_registry import FallTrackerRegistry
from app.services.pose_geometry import NormalizedKeypoint, PoseGeometry


def make_geom(
    angle: float = 85.0,
    center_y: float = 300.0,
    height: float = 200.0,
    aspect_ratio: float = 2.5,
    torso_length: float = 120.0,
    angle_3d: float = 85.0,
) -> PoseGeometry:
    return PoseGeometry(
        torso_angle_deg=angle,
        center_height=0.6,
        aspect_ratio=aspect_ratio,
        center_y_px=center_y,
        bbox_height_px=height,
        bbox_width_px=80.0,
        keypoints_detected=33,
        torso_length_px=torso_length,
        torso_angle_3d_deg=angle_3d,
    )


def make_kps(shift_x: float = 0.0) -> list[NormalizedKeypoint]:
    return [NormalizedKeypoint(x=0.5 + shift_x, y=0.5, visibility=0.9) for _ in range(33)]


def test_fall_tracker_history_requires_10_frames_ac16_2() -> None:
    tracker = FallTracker("cam1", "sess1", "track1")
    t0 = datetime(2026, 10, 11, 12, 0, 0, tzinfo=UTC)
    geom_standing = make_geom(angle=85.0, center_y=200.0, height=200.0)
    kps = make_kps()

    # Nạp 10 frame đứng thẳng
    for i in range(10):
        res = tracker.evaluate_frame(
            observed_at=t0 + timedelta(milliseconds=i * 200),
            frame_id=f"f{i}",
            keypoints=kps,
            geometry=geom_standing,
            pose_available=True,
            reason="NORMAL_POSTURE",
        )
        assert res["state"] == "MONITORING"
        if i < 9:
            assert res["reason"] == "HISTORY_INSUFFICIENT"
        else:
            # Frame thứ 10: lúc này history mới có 9 frame trước nó -> vẫn HISTORY_INSUFFICIENT
            assert res["reason"] == "HISTORY_INSUFFICIENT"

    # Frame thứ 11 (sau khi history đã có đủ 10 frame đứng thẳng): vẫn đứng thẳng
    res_11 = tracker.evaluate_frame(
        observed_at=t0 + timedelta(milliseconds=10 * 200),
        frame_id="f10",
        keypoints=kps,
        geometry=geom_standing,
        pose_available=True,
        reason="NORMAL_POSTURE",
    )
    assert res_11["state"] == "MONITORING"
    assert res_11["reason"] == "NORMAL_POSTURE"

    # Frame thứ 12: Ngã! Góc 15 độ, trọng tâm hạ từ 200 xuống 300 (drop = 100/200 = 0.50 >= 0.20)
    geom_fall = make_geom(angle=15.0, center_y=300.0, height=100.0)
    res_12 = tracker.evaluate_frame(
        observed_at=t0 + timedelta(milliseconds=11 * 200),
        frame_id="f11",
        keypoints=kps,
        geometry=geom_fall,
        pose_available=True,
        reason="NORMAL_POSTURE",
    )
    # AC16-2: Phải vào CANDIDATE và có episodeId
    assert res_12["state"] == "CANDIDATE"
    assert res_12["reason"] == "FALL_CANDIDATE"
    assert res_12["episodeId"] is not None
    assert res_12["candidateStartedAt"] is not None


def test_fall_tracker_rest_area_suppression_ac17_3() -> None:
    tracker = FallTracker("cam1", "sess1", "track1")
    t0 = datetime(2026, 10, 11, 12, 0, 0, tzinfo=UTC)
    geom_standing = make_geom(angle=85.0, center_y=200.0, height=200.0)
    kps = make_kps()

    for i in range(10):
        tracker.evaluate_frame(
            observed_at=t0 + timedelta(milliseconds=i * 200),
            frame_id=f"f{i}",
            keypoints=kps,
            geometry=geom_standing,
            pose_available=True,
            reason="NORMAL_POSTURE",
        )

    # Frame ngã nhưng trong REST_AREA
    geom_fall = make_geom(angle=10.0, center_y=300.0, height=100.0)
    res = tracker.evaluate_frame(
        observed_at=t0 + timedelta(milliseconds=11 * 200),
        frame_id="f_rest",
        keypoints=kps,
        geometry=geom_fall,
        pose_available=True,
        reason="NORMAL_POSTURE",
        in_rest_area=True,
    )
    # Không được tạo candidate hay confirmed
    assert res["state"] == "MONITORING" or res["state"] == "CANCELLED"
    assert res["reason"] == "REST_AREA"
    assert res["episodeId"] is None


def test_fall_tracker_missing_pose_grace_period_ac16_3() -> None:
    tracker = FallTracker("cam1", "sess1", "track1")
    t0 = datetime(2026, 10, 11, 12, 0, 0, tzinfo=UTC)
    geom_standing = make_geom(angle=85.0, center_y=200.0, height=200.0)
    kps = make_kps()

    for i in range(10):
        tracker.evaluate_frame(
            observed_at=t0 + timedelta(milliseconds=i * 200),
            frame_id=f"f{i}",
            keypoints=kps,
            geometry=geom_standing,
            pose_available=True,
            reason="NORMAL_POSTURE",
        )

    # Trigger candidate
    geom_fall = make_geom(angle=15.0, center_y=300.0, height=100.0)
    res_cand = tracker.evaluate_frame(
        observed_at=t0 + timedelta(seconds=2.0),
        frame_id="f_fall",
        keypoints=kps,
        geometry=geom_fall,
        pose_available=True,
        reason="NORMAL_POSTURE",
    )
    assert res_cand["state"] == "CANDIDATE"

    # Mất pose ở giây thứ 3 (sau candidate 1 giây) -> vẫn CANDIDATE, reset immobile
    res_missing_1 = tracker.evaluate_frame(
        observed_at=t0 + timedelta(seconds=3.0),
        frame_id="f_missing_1",
        keypoints=None,
        geometry=None,
        pose_available=False,
        reason="NO_POSE",
    )
    assert res_missing_1["state"] == "CANDIDATE"
    assert res_missing_1["poseAvailable"] is False
    assert res_missing_1["immobileSeconds"] == 0.0
    assert res_missing_1["missingPoseSeconds"] == 1.0

    # Mất pose quá 5 giây (ở giây thứ 7.1, tính từ 2.0s) -> CANCELLED, MISSING_TIMEOUT
    res_missing_timeout = tracker.evaluate_frame(
        observed_at=t0 + timedelta(seconds=7.1),
        frame_id="f_missing_timeout",
        keypoints=None,
        geometry=None,
        pose_available=False,
        reason="NO_POSE",
    )
    assert res_missing_timeout["state"] == "CANCELLED"
    assert res_missing_timeout["reason"] == "MISSING_TIMEOUT"


def test_fall_tracker_recovered_when_standing_up_ac17_2() -> None:
    tracker = FallTracker("cam1", "sess1", "track1")
    t0 = datetime(2026, 10, 11, 12, 0, 0, tzinfo=UTC)
    geom_standing = make_geom(angle=85.0, center_y=200.0, height=200.0)
    kps = make_kps()

    for i in range(10):
        tracker.evaluate_frame(
            observed_at=t0 + timedelta(milliseconds=i * 200),
            frame_id=f"f{i}",
            keypoints=kps,
            geometry=geom_standing,
            pose_available=True,
            reason="NORMAL_POSTURE",
        )

    # Vào candidate
    geom_fall = make_geom(angle=15.0, center_y=300.0, height=100.0)
    tracker.evaluate_frame(
        observed_at=t0 + timedelta(seconds=2.0),
        frame_id="f_fall",
        keypoints=kps,
        geometry=geom_fall,
        pose_available=True,
        reason="NORMAL_POSTURE",
    )

    # Đứng dậy (góc 70 độ >= 60 độ) trước 3s
    geom_stand_up = make_geom(angle=70.0, center_y=220.0, height=180.0)
    res_stand = tracker.evaluate_frame(
        observed_at=t0 + timedelta(seconds=5.0),
        frame_id="f_stand",
        keypoints=kps,
        geometry=geom_stand_up,
        pose_available=True,
        reason="NORMAL_POSTURE",
    )
    assert res_stand["state"] == "CANCELLED"
    assert res_stand["reason"] == "RECOVERED"


def test_fall_tracker_registry_and_sweeper() -> None:
    registry = FallTrackerRegistry.get_instance()
    tracker = registry.get_tracker("cam1", "sess1", "track1")
    assert tracker is not None
    assert tracker.track_id == "track1"

    # Sweep khi chua co timeout
    assert registry.sweep_all() == 0


def test_fall_tracker_startup_prone_never_creates_candidate() -> None:
    tracker = FallTracker("cam1", "sess1", "track_prone")
    t0 = datetime(2026, 10, 11, 12, 0, 0, tzinfo=UTC)
    for i in range(120):
        result = tracker.evaluate_frame(
            observed_at=t0 + timedelta(milliseconds=i * 200),
            frame_id=f"f{i}",
            keypoints=make_kps(),
            geometry=make_geom(angle=10.0, center_y=300.0, height=100.0),
            pose_available=True,
            reason="NORMAL_POSTURE",
        )
        assert result["state"] == "MONITORING"
        assert result["episodeId"] is None


def test_fall_tracker_axial_fall_candidate() -> None:
    """Nga doc camera: goc 2D van dung (75 do) nhung than co ngan va drop >= 0.20 -> CANDIDATE."""
    tracker = FallTracker("cam1", "sess1", "track_axial")
    t0 = datetime(2026, 10, 11, 12, 0, 0, tzinfo=UTC)
    kps = make_kps()
    geom_standing = make_geom(
        angle=85.0, center_y=200.0, height=200.0, torso_length=120.0, angle_3d=85.0
    )

    # 10 frame dung thang
    for i in range(10):
        tracker.evaluate_frame(
            observed_at=t0 + timedelta(milliseconds=i * 200),
            frame_id=f"f{i}",
            keypoints=kps,
            geometry=geom_standing,
            pose_available=True,
            reason="NORMAL_POSTURE",
        )

    # Frame 11: Nga doc huong vao camera (goc 2D van 75 do, nhung torso_length co lai con 40px (<55%), drop tu 200 -> 300)
    geom_axial_fall = make_geom(
        angle=75.0,
        center_y=300.0,
        height=100.0,
        aspect_ratio=0.8,
        torso_length=40.0,
        angle_3d=25.0,
    )
    res_axial = tracker.evaluate_frame(
        observed_at=t0 + timedelta(milliseconds=11 * 200),
        frame_id="f11",
        keypoints=kps,
        geometry=geom_axial_fall,
        pose_available=True,
        reason="NORMAL_POSTURE",
    )
    assert res_axial["state"] == "CANDIDATE"
    assert res_axial["reason"] in ("FALL_CANDIDATE", "AXIAL_FALL_CANDIDATE")
    assert res_axial["episodeId"] is not None


def test_fall_tracker_axial_fall_confirms_when_center_y_drifts() -> None:
    """Nga doc camera: sau khi vao CANDIDATE, center_y co the hoi nhich len (< 0.20) van dem du -> CONFIRMED."""
    tracker = FallTracker("cam1", "sess1", "track_axial_confirm")
    t0 = datetime(2026, 10, 11, 12, 0, 0, tzinfo=UTC)
    kps = make_kps()
    geom_standing = make_geom(
        angle=85.0, center_y=200.0, height=200.0, torso_length=120.0, angle_3d=85.0
    )

    for i in range(10):
        tracker.evaluate_frame(
            observed_at=t0 + timedelta(milliseconds=i * 200),
            frame_id=f"f{i}",
            keypoints=kps,
            geometry=geom_standing,
            pose_available=True,
            reason="NORMAL_POSTURE",
        )

    # Frame 10: Vao CANDIDATE voi drop >= 0.20 va angle_3d < 30
    geom_entry = make_geom(
        angle=85.0,
        center_y=250.0,
        height=140.0,
        torso_length=60.0,
        angle_3d=10.0,
    )
    res_entry = tracker.evaluate_frame(
        observed_at=t0 + timedelta(seconds=2.0),
        frame_id="f_entry",
        keypoints=kps,
        geometry=geom_entry,
        pose_available=True,
        reason="NORMAL_POSTURE",
    )
    assert res_entry["state"] == "CANDIDATE"

    # Cac frame tiep theo nam im nhung center_y hoi nhich len (drop ~ 0.05 < 0.20)
    geom_lying_axial = make_geom(
        angle=87.0,
        center_y=210.0,
        height=120.0,
        torso_length=55.0,
        angle_3d=8.0,
    )
    last_res = res_entry
    for step in range(1, 17):
        last_res = tracker.evaluate_frame(
            observed_at=t0 + timedelta(seconds=2.0 + step * 0.2),
            frame_id=f"f_still_{step}",
            keypoints=kps,
            geometry=geom_lying_axial,
            pose_available=True,
            reason="NORMAL_POSTURE",
        )

    assert last_res["state"] == "CONFIRMED"
    assert last_res["reason"] == "IMMOBILE_CONFIRMED"


def test_fall_tracker_dropout_grace_freezes_without_adding_blind_time(monkeypatch) -> None:
    """Khi bat FALL_IMMOBILITY_DROPOUT_GRACE_SECONDS, mat pose ngan giu nguyen bo dem nhung khong cong thoi gian mu."""
    from app.config import get_settings

    monkeypatch.setenv("FALL_IMMOBILITY_DROPOUT_GRACE_SECONDS", "0.5")
    get_settings.cache_clear()
    try:
        tracker = FallTracker("cam1", "sess1", "track_dropout")
        t0 = datetime(2026, 10, 11, 12, 0, 0, tzinfo=UTC)
        kps = make_kps()
        geom_standing = make_geom(angle=85.0, center_y=200.0, height=200.0)
        geom_fall = make_geom(angle=15.0, center_y=300.0, height=100.0)

        for i in range(10):
            tracker.evaluate_frame(
                observed_at=t0 + timedelta(milliseconds=i * 200),
                frame_id=f"f{i}",
                keypoints=kps,
                geometry=geom_standing,
                pose_available=True,
                reason="NORMAL_POSTURE",
            )

        # Vao CANDIDATE va dem 1.0s immobile
        tracker.evaluate_frame(
            t0 + timedelta(seconds=2.0), "f_cand", kps, geom_fall, True, "NORMAL_POSTURE"
        )
        for step in range(1, 6):
            tracker.evaluate_frame(
                t0 + timedelta(seconds=2.0 + step * 0.2),
                f"f_imm_{step}",
                kps,
                geom_fall,
                True,
                "NORMAL_POSTURE",
            )
        assert tracker.immobile_seconds == 1.0

        # Mat pose 0.2s (<= 0.5s grace): freeze tai 1.0s
        res_miss = tracker.evaluate_frame(
            t0 + timedelta(seconds=3.2), "f_miss", None, None, False, "NO_POSE"
        )
        assert res_miss["state"] == "CANDIDATE"
        assert res_miss["immobileSeconds"] == 1.0

        # Frame dau tien co pose lai o 3.4s: tiep tuc giu 1.0s (khong cong thoi gian mu 0.4s)
        res_back = tracker.evaluate_frame(
            t0 + timedelta(seconds=3.4), "f_back", kps, geom_fall, True, "NORMAL_POSTURE"
        )
        assert res_back["immobileSeconds"] == 1.0

        # Frame ke tiep o 3.6s: cong tiep +0.2s -> 1.2s
        res_next = tracker.evaluate_frame(
            t0 + timedelta(seconds=3.6), "f_next", kps, geom_fall, True, "NORMAL_POSTURE"
        )
        assert res_next["immobileSeconds"] == 1.2

        # Mat pose vuot grace (0.8s > 0.5s): reset ve 0.0
        res_long_miss = tracker.evaluate_frame(
            t0 + timedelta(seconds=4.4), "f_miss_long", None, None, False, "NO_POSE"
        )
        assert res_long_miss["state"] == "CANDIDATE"
        assert res_long_miss["immobileSeconds"] == 0.0
    finally:
        monkeypatch.delenv("FALL_IMMOBILITY_DROPOUT_GRACE_SECONDS", raising=False)
        get_settings.cache_clear()


def test_fall_tracker_candidate_cancelled_by_rest_area_and_timeouts() -> None:
    """Cover CANDIDATE cancellation via REST_AREA, CANDIDATE_TIMEOUT in evaluate_frame, and sweep."""
    t0 = datetime(2026, 10, 11, 13, 0, 0, tzinfo=UTC)
    kps = make_kps()
    geom_standing = make_geom(angle=85.0, center_y=200.0, height=200.0)
    geom_fall = make_geom(angle=15.0, center_y=300.0, height=100.0)

    # 1. REST_AREA cancels active CANDIDATE
    tracker_rest = FallTracker("cam1", "sess1", "track_rest_cancel")
    for i in range(10):
        tracker_rest.evaluate_frame(
            t0 + timedelta(milliseconds=i * 200),
            f"r_init_{i}",
            kps,
            geom_standing,
            True,
            "NORMAL_POSTURE",
        )
    res_cand = tracker_rest.evaluate_frame(
        t0 + timedelta(seconds=2.0), "r_cand", kps, geom_fall, True, "NORMAL_POSTURE"
    )
    assert res_cand["state"] == "CANDIDATE"
    res_rest = tracker_rest.evaluate_frame(
        t0 + timedelta(seconds=2.4),
        "r_rest",
        kps,
        geom_fall,
        True,
        "REST_AREA",
        in_rest_area=True,
    )
    assert res_rest["state"] == "CANCELLED"
    assert res_rest["reason"] == "REST_AREA"

    # 2. CANDIDATE_TIMEOUT inside _handle_valid_pose (> fall_candidate_max_seconds = 60s)
    tracker_eval_timeout = FallTracker("cam1", "sess1", "track_eval_timeout")
    for i in range(10):
        tracker_eval_timeout.evaluate_frame(
            t0 + timedelta(milliseconds=i * 200),
            f"e_init_{i}",
            kps,
            geom_standing,
            True,
            "NORMAL_POSTURE",
        )
    tracker_eval_timeout.evaluate_frame(
        t0 + timedelta(seconds=2.0), "e_cand", kps, geom_fall, True, "NORMAL_POSTURE"
    )
    # Feed moving frames every 1.0s up to 63.0s so candidate stays active but keeps resetting immobility
    last_eval = None
    for sec in range(3, 64):
        kps_moving = make_kps(shift_x=(sec % 2) * 0.15)
        last_eval = tracker_eval_timeout.evaluate_frame(
            t0 + timedelta(seconds=float(sec)),
            f"e_move_{sec}",
            kps_moving,
            geom_fall,
            True,
            "NORMAL_POSTURE",
        )
    assert last_eval is not None
    assert last_eval["state"] == "CANCELLED"
    assert last_eval["reason"] == "CANDIDATE_TIMEOUT"

    # 3. CANDIDATE_TIMEOUT inside sweep() when pose is still fresh (< 5s) but candidate > 60s
    tracker_sweep_timeout = FallTracker("cam1", "sess1", "track_sweep_timeout")
    for i in range(10):
        tracker_sweep_timeout.evaluate_frame(
            t0 + timedelta(milliseconds=i * 200),
            f"s_init_{i}",
            kps,
            geom_standing,
            True,
            "NORMAL_POSTURE",
        )
    tracker_sweep_timeout.evaluate_frame(
        t0 + timedelta(seconds=2.0), "s_cand", kps, geom_fall, True, "NORMAL_POSTURE"
    )
    for sec in range(3, 61):
        kps_moving = make_kps(shift_x=(sec % 2) * 0.15)
        tracker_sweep_timeout.evaluate_frame(
            t0 + timedelta(seconds=float(sec)),
            f"s_move_{sec}",
            kps_moving,
            geom_fall,
            True,
            "NORMAL_POSTURE",
        )
    assert tracker_sweep_timeout.state == "CANDIDATE"
    should_evict = tracker_sweep_timeout.sweep(t0 + timedelta(seconds=63.0))
    assert should_evict is False
    assert tracker_sweep_timeout.state == "CANCELLED"
    assert tracker_sweep_timeout.reason == "CANDIDATE_TIMEOUT"


def test_fall_tracker_registry_eviction_and_ttl_sweep(monkeypatch: pytest.MonkeyPatch) -> None:
    from app.config import get_settings
    from app.services.fall_tracker_registry import FallTrackerRegistry

    FallTrackerRegistry.reset_instance()
    monkeypatch.setenv("POSE_MAX_TRACKS", "2")
    monkeypatch.setenv("POSE_TRACK_TTL_SECONDS", "10")
    get_settings.cache_clear()
    try:
        reg = FallTrackerRegistry.get_instance()
        t1 = reg.get_tracker("cam", "s1", "t1")
        t2 = reg.get_tracker("cam", "s1", "t2")
        assert len(reg._trackers) == 2
        # Adding t3 exceeds POSE_MAX_TRACKS=2 -> evicts oldest t1
        t3 = reg.get_tracker("cam", "s1", "t3")
        assert ("cam", "s1", "t1") not in reg._trackers
        assert reg.get_tracker("cam", "s1", "t2") is t2
        assert reg.get_tracker("cam", "s1", "t3") is t3

        # Make t2 stale beyond POSE_TRACK_TTL_SECONDS=10 -> sweep_all removes t2
        t2.last_valid_pose_at = datetime.now(UTC) - timedelta(seconds=30)
        removed = reg.sweep_all()
        assert removed >= 1
        assert ("cam", "s1", "t2") not in reg._trackers
        assert t1 is not t3
    finally:
        FallTrackerRegistry.reset_instance()
        monkeypatch.delenv("POSE_MAX_TRACKS", raising=False)
        monkeypatch.delenv("POSE_TRACK_TTL_SECONDS", raising=False)
        get_settings.cache_clear()
