"""Unit tests for CLI guards and atomic cache cleanup in extract_pose_cache.py."""

from __future__ import annotations

import argparse
import gzip
import json
from pathlib import Path

import pytest

from scripts import extract_pose_cache as epc


@pytest.mark.parametrize("bad_limit", ["0", "-1", "-5", "1.5", "abc"])
def test_limit_rejects_non_positive_and_non_integer(bad_limit: str) -> None:
    with pytest.raises(argparse.ArgumentTypeError):
        epc._positive_int(bad_limit)

    parser = epc.build_parser()
    with pytest.raises(SystemExit) as exc_info:
        parser.parse_args(["--dataset", "ds", "--output", "out.json.gz", "--limit", bad_limit])
    assert exc_info.value.code == 2


def test_limit_accepts_positive_integer() -> None:
    parser = epc.build_parser()
    args = parser.parse_args(["--dataset", "ds", "--output", "out.json.gz", "--limit", "5"])
    assert args.limit == 5


@pytest.mark.parametrize("filename", ["cache.json.gz", "cache.json"])
def test_write_cache_atomically_succeeds_without_leftover_tmp(
    tmp_path: Path, filename: str
) -> None:
    output_path = tmp_path / "nested" / filename
    payload = {"schemaVersion": epc.CACHE_SCHEMA_VERSION, "totalClips": 1, "clips": []}

    epc._write_cache_atomically(output_path, payload)

    assert output_path.exists()
    assert not output_path.with_name(f"{output_path.name}.tmp").exists()
    if output_path.suffix == ".gz":
        with gzip.open(output_path, "rt", encoding="utf-8") as gz:
            loaded = json.load(gz)
    else:
        loaded = json.loads(output_path.read_text(encoding="utf-8"))
    assert loaded == payload


def test_write_cache_atomically_cleans_tmp_on_replace_failure(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    output_path = tmp_path / "cache.json.gz"
    output_path.write_bytes(b"existing-good-cache")
    tmp_path_expected = output_path.with_name(f"{output_path.name}.tmp")

    def _boom(self: Path, target: Path) -> Path:
        assert self == tmp_path_expected
        assert self.exists()
        raise OSError("simulated replace failure")

    monkeypatch.setattr(Path, "replace", _boom)

    with pytest.raises(OSError, match="simulated replace failure"):
        epc._write_cache_atomically(output_path, {"schemaVersion": epc.CACHE_SCHEMA_VERSION})

    assert not tmp_path_expected.exists()
    assert output_path.read_bytes() == b"existing-good-cache"


def test_write_cache_atomically_cleans_tmp_on_write_failure(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    output_path = tmp_path / "cache.json"
    tmp_path_expected = output_path.with_name(f"{output_path.name}.tmp")

    def _fail_write(self: Path, _data: str, **_kwargs: object) -> int:
        self.write_bytes(b"partial-bytes")
        raise OSError("disk full")

    monkeypatch.setattr(Path, "write_text", _fail_write)

    with pytest.raises(OSError, match="disk full"):
        epc._write_cache_atomically(output_path, {"schemaVersion": epc.CACHE_SCHEMA_VERSION})

    assert not tmp_path_expected.exists()
    assert not output_path.exists()
