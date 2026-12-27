"""Unit tests for cache safety and CLI guards in evaluate_recovery_multicam.py."""

from __future__ import annotations

import argparse
import gzip
import json
import math
from pathlib import Path

import numpy as np
import pytest

from app.services.pose_geometry import NormalizedKeypoint
from scripts import evaluate_recovery_multicam as erm


def _write_cache(cache_path: Path, clip_ids: list[str], schema_version: str | None = None) -> None:
    payload = {
        "schemaVersion": schema_version or erm.MULTICAM_CACHE_SCHEMA_VERSION,
        "createdAt": "2026-12-27T00:00:00+00:00",
        "sampleFps": 5.0,
        "totalClips": len(clip_ids),
        "errors": [],
        "clips": [
            {
                "clipId": cid,
                "fps": 25.0,
                "frameCount": 1,
                "width": 640,
                "height": 480,
                "durationSeconds": 0.04,
                "samples": [],
            }
            for cid in clip_ids
        ],
    }
    cache_path.parent.mkdir(parents=True, exist_ok=True)
    with gzip.open(cache_path, "wt", encoding="utf-8") as gz:
        gz.write(json.dumps(payload, separators=(",", ":"), allow_nan=False))


def _read_cache(cache_path: Path) -> dict:
    with gzip.open(cache_path, "rt", encoding="utf-8") as gz:
        return json.load(gz)


def _make_fake_dataset(dataset_dir: Path, count: int = 5) -> None:
    chute = dataset_dir / "chute01"
    chute.mkdir(parents=True, exist_ok=True)
    for i in range(1, count + 1):
        (chute / f"cam{i}.avi").write_bytes(b"fake-avi")


class _FakeVideoCapture:
    def __init__(self, _path: str) -> None:
        self._reads = 0

    def isOpened(self) -> bool:  # noqa: N802 - mirrors cv2.VideoCapture.isOpened
        return True

    def get(self, prop: int) -> float:
        if prop == erm.cv2.CAP_PROP_FPS:
            return 25.0
        if prop == erm.cv2.CAP_PROP_FRAME_COUNT:
            return 1.0
        return 0.0

    def read(self) -> tuple[bool, np.ndarray | None]:
        if self._reads == 0:
            self._reads += 1
            return True, np.zeros((480, 640, 3), dtype=np.uint8)
        return False, None

    def release(self) -> None:
        pass


class _FakeEstimator:
    def __init__(self, _model_path: Path | None = None) -> None:
        self.closed = False

    def estimate(self, _image: np.ndarray, _bbox: dict | None):
        kps = [
            NormalizedKeypoint(x=0.5, y=0.5, z=float("nan") if i == 11 else 0.0, visibility=0.9)
            for i in range(33)
        ]
        return kps, None, True, "NORMAL_POSTURE"

    def close(self) -> None:
        self.closed = True


def _patch_video_and_pose(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(erm.cv2, "VideoCapture", _FakeVideoCapture)
    monkeypatch.setattr(erm, "PoseEstimator", _FakeEstimator)


def test_force_extract_with_limit_does_not_overwrite_full_cache(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    _patch_video_and_pose(monkeypatch)
    dataset_dir = tmp_path / "dataset"
    _make_fake_dataset(dataset_dir, count=5)

    cache_path = tmp_path / "cache.json.gz"
    original_ids = [f"chute01/cam{i}.avi" for i in range(1, 193)]
    _write_cache(cache_path, original_ids)
    original_bytes = cache_path.read_bytes()

    limited_clips = erm.extract_or_load_cache(
        dataset_dir=dataset_dir,
        cache_path=cache_path,
        model_path=None,
        sample_fps=5.0,
        limit=3,
        force_extract=True,
    )

    assert len(limited_clips) == 3
    assert cache_path.read_bytes() == original_bytes
    assert not cache_path.with_name(f"{cache_path.name}.tmp").exists()

    out = capsys.readouterr().out
    assert "WARNING" in out
    assert "--limit=3" in out

    # Subsequent run without --limit or --force-extract still loads all 192 original clips intact.
    reloaded = erm.extract_or_load_cache(
        dataset_dir=None,
        cache_path=cache_path,
        model_path=None,
        sample_fps=5.0,
        limit=None,
        force_extract=False,
    )
    assert len(reloaded) == 192


def test_limit_without_existing_cache_does_not_create_partial_cache(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    _patch_video_and_pose(monkeypatch)
    dataset_dir = tmp_path / "dataset"
    _make_fake_dataset(dataset_dir, count=5)

    cache_path = tmp_path / "nested" / "cache.json.gz"
    clips = erm.extract_or_load_cache(
        dataset_dir=dataset_dir,
        cache_path=cache_path,
        model_path=None,
        sample_fps=5.0,
        limit=2,
        force_extract=False,
    )

    assert len(clips) == 2
    assert not cache_path.exists()
    assert not cache_path.parent.exists()
    out = capsys.readouterr().out
    assert "WARNING" in out
    assert "Skipping cache write" in out


def test_limit_when_loading_existing_cache_slices_in_memory_without_modifying_file(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    cache_path = tmp_path / "cache.json.gz"
    _write_cache(cache_path, [f"chute01/cam{i}.avi" for i in range(1, 11)])
    original_bytes = cache_path.read_bytes()

    clips = erm.extract_or_load_cache(
        dataset_dir=None,
        cache_path=cache_path,
        model_path=None,
        sample_fps=5.0,
        limit=3,
        force_extract=False,
    )

    assert len(clips) == 3
    assert cache_path.read_bytes() == original_bytes
    assert "WARNING" in capsys.readouterr().out


def test_full_extract_without_limit_writes_v2_cache_with_nan_sanitization(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _patch_video_and_pose(monkeypatch)
    dataset_dir = tmp_path / "dataset"
    _make_fake_dataset(dataset_dir, count=4)
    cache_path = tmp_path / "cache.json.gz"

    clips = erm.extract_or_load_cache(
        dataset_dir=dataset_dir,
        cache_path=cache_path,
        model_path=None,
        sample_fps=5.0,
        limit=None,
        force_extract=False,
    )

    assert len(clips) == 4
    assert cache_path.exists()
    data = _read_cache(cache_path)
    assert data["schemaVersion"] == erm.MULTICAM_CACHE_SCHEMA_VERSION
    assert data["totalClips"] == 4
    # Landmark 11 had NaN z -> serialized as JSON null, restored to NaN.
    z11_serialized = data["clips"][0]["samples"][0]["keypoints"][11][2]
    assert z11_serialized is None
    assert math.isnan(erm._restore_float(z11_serialized))


@pytest.mark.parametrize("bad_limit", [0, -1, -5])
def test_invalid_limit_rejected_by_function_and_cli_parser(tmp_path: Path, bad_limit: int) -> None:
    with pytest.raises(ValueError, match="limit must be >= 1"):
        erm.extract_or_load_cache(
            dataset_dir=tmp_path,
            cache_path=tmp_path / "cache.json.gz",
            model_path=None,
            sample_fps=5.0,
            limit=bad_limit,
            force_extract=False,
        )

    with pytest.raises(argparse.ArgumentTypeError):
        erm._positive_int(str(bad_limit))


def test_incompatible_schema_version_raises_value_error(tmp_path: Path) -> None:
    cache_path = tmp_path / "stale.json.gz"
    _write_cache(cache_path, ["chute01/cam1.avi"], schema_version="multicam-pose-cache-v1")

    with pytest.raises(ValueError, match="Incompatible cache schemaVersion"):
        erm.extract_or_load_cache(
            dataset_dir=None,
            cache_path=cache_path,
            model_path=None,
            sample_fps=5.0,
            limit=None,
            force_extract=False,
        )


def test_force_extract_all_videos_fail_preserves_existing_cache_byte_for_byte(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    class _BrokenVideoCapture(_FakeVideoCapture):
        def isOpened(self) -> bool:  # noqa: N802
            return False

    monkeypatch.setattr(erm.cv2, "VideoCapture", _BrokenVideoCapture)
    monkeypatch.setattr(erm, "PoseEstimator", _FakeEstimator)

    dataset_dir = tmp_path / "dataset"
    _make_fake_dataset(dataset_dir, count=3)
    cache_path = tmp_path / "cache.json.gz"
    _write_cache(cache_path, ["chute01/cam1.avi", "chute01/cam2.avi"])
    original_bytes = cache_path.read_bytes()

    with pytest.raises(RuntimeError, match="No clips extracted"):
        erm.extract_or_load_cache(
            dataset_dir=dataset_dir,
            cache_path=cache_path,
            model_path=None,
            sample_fps=5.0,
            limit=None,
            force_extract=True,
        )

    assert cache_path.read_bytes() == original_bytes
    assert not cache_path.with_name(f"{cache_path.name}.tmp").exists()


def test_force_extract_partial_video_failure_preserves_existing_cache_byte_for_byte(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    class _PartialFailVideoCapture(_FakeVideoCapture):
        def __init__(self, path: str) -> None:
            super().__init__(path)
            self._should_fail = path.endswith("cam2.avi")

        def isOpened(self) -> bool:  # noqa: N802
            return not self._should_fail

    monkeypatch.setattr(erm.cv2, "VideoCapture", _PartialFailVideoCapture)
    monkeypatch.setattr(erm, "PoseEstimator", _FakeEstimator)

    dataset_dir = tmp_path / "dataset"
    _make_fake_dataset(dataset_dir, count=3)
    cache_path = tmp_path / "cache.json.gz"
    _write_cache(cache_path, ["chute01/cam1.avi", "chute01/cam2.avi", "chute01/cam3.avi"])
    original_bytes = cache_path.read_bytes()

    with pytest.raises(RuntimeError, match="existing cache"):
        erm.extract_or_load_cache(
            dataset_dir=dataset_dir,
            cache_path=cache_path,
            model_path=None,
            sample_fps=5.0,
            limit=None,
            force_extract=True,
        )

    assert cache_path.read_bytes() == original_bytes
    assert not cache_path.with_name(f"{cache_path.name}.tmp").exists()


def test_extract_without_existing_cache_all_videos_fail_does_not_create_cache(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    class _BrokenVideoCapture(_FakeVideoCapture):
        def isOpened(self) -> bool:  # noqa: N802
            return False

    monkeypatch.setattr(erm.cv2, "VideoCapture", _BrokenVideoCapture)
    monkeypatch.setattr(erm, "PoseEstimator", _FakeEstimator)

    dataset_dir = tmp_path / "dataset"
    _make_fake_dataset(dataset_dir, count=3)
    cache_path = tmp_path / "nested" / "cache.json.gz"

    with pytest.raises(RuntimeError, match="No clips extracted"):
        erm.extract_or_load_cache(
            dataset_dir=dataset_dir,
            cache_path=cache_path,
            model_path=None,
            sample_fps=5.0,
            limit=None,
            force_extract=False,
        )

    assert not cache_path.exists()
    assert not cache_path.parent.exists()


def test_force_extract_all_videos_succeed_replaces_existing_cache(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _patch_video_and_pose(monkeypatch)
    dataset_dir = tmp_path / "dataset"
    _make_fake_dataset(dataset_dir, count=4)
    cache_path = tmp_path / "cache.json.gz"
    _write_cache(cache_path, ["chute01/old_only.avi"])

    clips = erm.extract_or_load_cache(
        dataset_dir=dataset_dir,
        cache_path=cache_path,
        model_path=None,
        sample_fps=5.0,
        limit=None,
        force_extract=True,
    )

    assert len(clips) == 4
    data = _read_cache(cache_path)
    assert data["totalClips"] == 4
    assert data["errors"] == []
    assert [c["clipId"] for c in data["clips"]] == [
        "chute01/cam1.avi",
        "chute01/cam2.avi",
        "chute01/cam3.avi",
        "chute01/cam4.avi",
    ]


def test_force_extract_with_limit_all_videos_fail_raises_and_preserves_cache(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    class _BrokenVideoCapture(_FakeVideoCapture):
        def isOpened(self) -> bool:  # noqa: N802
            return False

    monkeypatch.setattr(erm.cv2, "VideoCapture", _BrokenVideoCapture)
    monkeypatch.setattr(erm, "PoseEstimator", _FakeEstimator)

    dataset_dir = tmp_path / "dataset"
    _make_fake_dataset(dataset_dir, count=3)
    cache_path = tmp_path / "cache.json.gz"
    _write_cache(cache_path, ["chute01/cam1.avi", "chute01/cam2.avi"])
    original_bytes = cache_path.read_bytes()

    with pytest.raises(RuntimeError, match="No clips extracted"):
        erm.extract_or_load_cache(
            dataset_dir=dataset_dir,
            cache_path=cache_path,
            model_path=None,
            sample_fps=5.0,
            limit=2,
            force_extract=True,
        )

    assert cache_path.read_bytes() == original_bytes
