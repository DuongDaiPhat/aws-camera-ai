"""Boundary and failure tests for the real gate embedder adapter."""

import hashlib
from pathlib import Path
from unittest.mock import Mock

import numpy as np
import pytest

from app.services.face_arcface import (
    ARCFACE_DST,
    ArcFaceOnnxRecognizer,
    _verify_sha256,
    umeyama_similarity,
)


@pytest.mark.parametrize("value", ["x" * 64, "abc", "0" * 64])
def test_rejects_bad_checksum(tmp_path: Path, value: str) -> None:
    model = tmp_path / "model.onnx"
    model.write_bytes(b"model")
    with pytest.raises(OSError):
        _verify_sha256(model, value)
    _verify_sha256(model, hashlib.sha256(b"model").hexdigest())


def test_missing_model() -> None:
    with pytest.raises(FileNotFoundError):
        ArcFaceOnnxRecognizer("/absent/model.onnx")


def test_alignment_recovers_translation_and_scale() -> None:
    source = ARCFACE_DST * 2 + [17, 29]
    matrix = umeyama_similarity(source, ARCFACE_DST)
    assert matrix is not None
    assert np.allclose(source @ matrix[:, :2].T + matrix[:, 2], ARCFACE_DST)
    assert umeyama_similarity(np.zeros((5, 2)), ARCFACE_DST) is None
    assert umeyama_similarity(np.zeros((4, 2)), ARCFACE_DST) is None


def test_inference_rejects_invalid_input_and_handles_bad_output() -> None:
    recognizer = object.__new__(ArcFaceOnnxRecognizer)
    recognizer._input_name = "input"
    recognizer._output_name = "output"
    recognizer._session = Mock()
    with pytest.raises(OSError, match="HxWx3"):
        recognizer.feature(np.zeros((112, 112), dtype=np.uint8))
    recognizer._session.run.side_effect = RuntimeError("provider down")
    with pytest.raises(OSError, match="ArcFace inference failed"):
        recognizer.feature(np.zeros((112, 112, 3), dtype=np.uint8))
    recognizer._session.run.side_effect = None
    recognizer._session.run.return_value = [np.zeros((1, 512))]
    assert not recognizer.feature(np.zeros((80, 80, 3), dtype=np.uint8)).any()
    empty = recognizer.align_crop(np.zeros((20, 20, 3), dtype=np.uint8), np.array([50, 50, 10, 10]))
    assert empty.shape == (112, 112, 3)
    assert not empty.any()


def test_verify_sha256_empty_and_invalid_hex(tmp_path: Path) -> None:
    model = tmp_path / "model.onnx"
    model.write_bytes(b"weights")
    _verify_sha256(model, "   ")
    with pytest.raises(OSError, match="Invalid FACE_GATE_EMBEDDER_SHA256"):
        _verify_sha256(model, "z" * 64)


def test_alignment_reflection_degenerate_and_bbox_resize_fallback() -> None:
    mirrored = ARCFACE_DST.copy()
    mirrored[:, 0] = -mirrored[:, 0]
    matrix = umeyama_similarity(mirrored, ARCFACE_DST)
    assert matrix is not None
    assert np.linalg.det(matrix[:, :2]) > 0

    assert umeyama_similarity(ARCFACE_DST, np.zeros((5, 2), dtype=np.float64)) is None

    recognizer = object.__new__(ArcFaceOnnxRecognizer)
    image = np.full((60, 60, 3), 200, dtype=np.uint8)
    # 4-element bbox triggers fallback crop + resize
    cropped_short = recognizer.align_crop(image, np.array([5.0, 5.0, 20.0, 20.0]))
    assert cropped_short.shape == (112, 112, 3)
    assert int(cropped_short.mean()) == 200

    # 14-element face with zero landmarks triggers umeyama None -> fallback crop + resize
    face_bad_lm = np.array([5.0, 5.0, 20.0, 20.0] + [0.0] * 10, dtype=np.float32)
    cropped_bad_lm = recognizer.align_crop(image, face_bad_lm)
    assert cropped_bad_lm.shape == (112, 112, 3)
    assert int(cropped_bad_lm.mean()) == 200


def test_init_error_paths_and_model_validation(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    from app.services import face_arcface

    model = tmp_path / "arcface.onnx"
    model.write_bytes(b"fake-onnx")

    def raise_import(_name: str):
        raise ImportError("no onnxruntime")

    monkeypatch.setattr(face_arcface.importlib, "import_module", raise_import)
    with pytest.raises(FileNotFoundError, match="onnxruntime is unavailable"):
        ArcFaceOnnxRecognizer(str(model))

    def make_fake_ort(inputs, outputs, run_error=None):
        session = Mock()
        session.get_inputs.return_value = inputs
        session.get_outputs.return_value = outputs
        fake_ort = Mock()
        fake_ort.SessionOptions.return_value = Mock()
        if run_error is not None:
            fake_ort.InferenceSession.side_effect = run_error
        else:
            fake_ort.InferenceSession.return_value = session
        return fake_ort

    monkeypatch.setattr(
        face_arcface.importlib,
        "import_module",
        lambda _n: make_fake_ort([], [], run_error=RuntimeError("corrupt")),
    )
    with pytest.raises(OSError, match="Failed to load ArcFace ONNX model"):
        ArcFaceOnnxRecognizer(str(model))

    bad_io = make_fake_ort([], [Mock(shape=[1, 512], name="out")])
    monkeypatch.setattr(face_arcface.importlib, "import_module", lambda _n: bad_io)
    with pytest.raises(OSError, match="input/output count"):
        ArcFaceOnnxRecognizer(str(model))

    bad_in_shape = make_fake_ort(
        [Mock(shape=[1, 3, 110, 110], name="in")],
        [Mock(shape=[1, 512], name="out")],
    )
    monkeypatch.setattr(face_arcface.importlib, "import_module", lambda _n: bad_in_shape)
    with pytest.raises(OSError, match="input shape"):
        ArcFaceOnnxRecognizer(str(model))

    bad_out_shape = make_fake_ort(
        [Mock(shape=[1, 3, 112, 112], name="in")],
        [Mock(shape=[1, 64], name="out")],
    )
    monkeypatch.setattr(face_arcface.importlib, "import_module", lambda _n: bad_out_shape)
    with pytest.raises(OSError, match="output shape"):
        ArcFaceOnnxRecognizer(str(model))
