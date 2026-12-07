"""Full-frame transport works without persons and never owns Frigate segments."""

import json
import os
import struct
import time
import unittest
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Event, Thread
from unittest.mock import Mock, patch
from urllib.request import Request, urlopen
from uuid import UUID

import cv2
import numpy as np
from fire_publisher import FireFramePublisher, FirePublisherSettings


class FirePublisherTests(unittest.TestCase):
    def test_empty_person_frame_publishes_matching_jpeg_identity(self) -> None:
        bgr = np.zeros((48, 64, 3), dtype=np.uint8)
        yuv = cv2.cvtColor(bgr, cv2.COLOR_BGR2YUV_I420)
        manager = Mock()
        manager.get.return_value = yuv
        published = Event()
        client = Mock()
        client.publish.side_effect = lambda *_args, **_kwargs: published.set()
        publisher = FireFramePublisher(
            FirePublisherSettings(enabled=True),
            {"camera": {"detect": {"width": 64, "height": 48}}},
            manager,
            client,
        )
        try:
            timestamp = time.time()
            publisher.enqueue(["camera", "shared-frame-1", timestamp, [], [], []])
            self.assertTrue(published.wait(2))
            args, kwargs = client.publish.call_args
            envelope = args[1]
            header_size = struct.unpack(">I", envelope[:4])[0]
            header = json.loads(envelope[4 : 4 + header_size])
            image = cv2.imdecode(
                np.frombuffer(envelope[4 + header_size :], np.uint8), cv2.IMREAD_COLOR
            )
            self.assertEqual(header["cameraSlug"], "camera")
            self.assertEqual((header["frameWidth"], header["frameHeight"]), (64, 48))
            self.assertEqual(image.shape, (48, 64, 3))
            self.assertEqual(kwargs, {"qos": 0, "retain": False})
            manager.close.assert_called_once_with("shared-frame-1")
            manager.delete.assert_not_called()
            manager.cleanup.assert_not_called()
        finally:
            publisher.close()

    def test_disabled_publisher_never_touches_shared_memory(self) -> None:
        manager = Mock()
        publisher = FireFramePublisher(FirePublisherSettings(), {}, manager, Mock())
        publisher.enqueue(["camera", "frame", time.time(), [], [], []])
        manager.get.assert_not_called()
        publisher.close()

    def test_expired_owner_segment_does_not_break_metadata_loop(self) -> None:
        manager = Mock()
        manager.get.side_effect = FileNotFoundError("Owner retired this frame")
        client = Mock()
        publisher = FireFramePublisher(
            FirePublisherSettings(enabled=True),
            {"camera": {"detect": {"width": 64, "height": 48}}},
            manager,
            client,
        )
        try:
            publisher.enqueue(["camera", "old-frame", time.time(), [], [], []])
            manager.close.assert_called_once_with("old-frame")
            client.publish.assert_not_called()
        finally:
            publisher.close()

    def test_publishes_newest_buffered_frame_when_worker_falls_behind(self) -> None:
        bgr = np.zeros((48, 64, 3), dtype=np.uint8)
        yuv = cv2.cvtColor(bgr, cv2.COLOR_BGR2YUV_I420)
        manager = Mock()
        manager.get.return_value = yuv
        first_started = Event()
        release_first = Event()
        second_published = Event()
        published_ids: list[str] = []

        def on_publish(_topic: str, envelope: bytes, **_kwargs: object) -> None:
            header_size = struct.unpack(">I", envelope[:4])[0]
            header = json.loads(envelope[4 : 4 + header_size])
            published_ids.append(header["frameId"])
            if len(published_ids) == 1:
                first_started.set()
                release_first.wait(2)
            else:
                second_published.set()

        client = Mock()
        client.publish.side_effect = on_publish
        publisher = FireFramePublisher(
            FirePublisherSettings(enabled=True, sample_fps=5),
            {"camera": {"detect": {"width": 64, "height": 48}}},
            manager,
            client,
        )
        try:
            now = time.time()
            # Keep all timestamps <= now and spaced >= 0.2s apart.
            t0, t1, t2 = now - 0.5, now - 0.25, now
            publisher.enqueue(["camera", "f0", t0, [], [], []])
            self.assertTrue(first_started.wait(2))
            publisher.enqueue(["camera", "f1", t1, [], [], []])
            publisher.enqueue(["camera", "f2", t2, [], [], []])
            release_first.set()
            self.assertTrue(second_published.wait(2))
            self.assertEqual(published_ids, [f"camera:{t0:.6f}", f"camera:{t2:.6f}"])
        finally:
            release_first.set()
            publisher.close()

    def test_from_env_and_admission_guards_and_publish_errors(self) -> None:
        with patch.dict(
            os.environ,
            {
                "FRIGATE_FIRE_FRAMES_ENABLED": "true",
                "FIRE_SAMPLE_FPS": "4",
                "FIRE_JPEG_QUALITY": "90",
            },
            clear=True,
        ):
            loaded = FirePublisherSettings.from_env()
            self.assertTrue(loaded.enabled)
            self.assertEqual(loaded.sample_fps, 4.0)

        with (
            patch.dict(os.environ, {"FIRE_SAMPLE_FPS": "9"}, clear=True),
            self.assertRaises(ValueError),
        ):
            FirePublisherSettings.from_env()

        with (
            patch.dict(os.environ, {"FIRE_MAX_CAMERAS": "0"}, clear=True),
            self.assertRaises(ValueError),
        ):
            FirePublisherSettings.from_env()

        manager = Mock()
        manager.get.return_value = None
        client = Mock()
        publisher = FireFramePublisher(
            FirePublisherSettings(
                enabled=True, max_cameras=1, sample_fps=2, max_bytes=16
            ),
            {
                "cam_disabled": {
                    "enabled": False,
                    "detect": {"width": 64, "height": 48},
                },
                "cam_odd": {"detect": {"width": 63, "height": 48}},
                "cam_ok": {"detect": {"width": 64, "height": 48}},
                "cam_extra": {"detect": {"width": 64, "height": 48}},
            },
            manager,
            client,
        )
        try:
            now = time.time()
            # 1. Disabled/unknown camera, stale/future timestamp
            publisher.enqueue(["unknown", "f0", now, [], [], []])
            publisher.enqueue(["cam_disabled", "f1", now, [], [], []])
            publisher.enqueue(["cam_ok", "f3", now - 10, [], [], []])
            publisher.enqueue(["cam_ok", "f4", now + 10, [], [], []])
            # 2. First admitted camera (`cam_ok`) gets None shared frame -> calls close
            publisher.enqueue(["cam_ok", "f5", now, [], [], []])
            self.assertEqual(manager.close.call_count, 1)
            # 3. Second frame within sample window + second camera beyond max_cameras=1
            publisher.enqueue(["cam_ok", "f6", now + 0.05, [], [], []])
            publisher.enqueue(["cam_extra", "f7", now, [], [], []])
            # 4. Odd resolution rejected on fresh camera capacity
            publisher.last_frame.clear()
            publisher.enqueue(["cam_odd", "f2", now, [], [], []])

            # Direct _publish guards: stale timestamp, max_bytes exceeded, oversized header, publish exception
            bgr = np.zeros((48, 64, 3), dtype=np.uint8)
            yuv = cv2.cvtColor(bgr, cv2.COLOR_BGR2YUV_I420)
            publisher._publish(
                {
                    "frameTimestamp": "2020-01-01T00:00:00.000Z",
                    "cameraSlug": "cam_ok",
                },
                yuv,
            )
            fresh_ts = time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime(time.time()))
            # Exceeds max_bytes=16
            publisher._publish({"frameTimestamp": fresh_ts}, yuv)
            # Oversized header & runtime error handled in _run loop
            publisher.settings = FirePublisherSettings(
                enabled=True, max_bytes=1_048_576
            )
            publisher._publish({"frameTimestamp": fresh_ts, "pad": "x" * 33_000}, yuv)
            client.publish.side_effect = RuntimeError("mqtt down")
            err_manager = Mock()
            err_manager.get.return_value = yuv
            publisher.frame_manager = err_manager
            with self.assertLogs("fire_publisher", level="WARNING"):
                publisher.enqueue(["cam_ok", "f-err", time.time(), [], [], []])
                time.sleep(0.2)
        finally:
            publisher.close()


def _bgr_solid_yuv(width: int, height: int, bgr: tuple[int, int, int]) -> np.ndarray:
    frame = np.full((height, width, 3), bgr, dtype=np.uint8)
    return cv2.cvtColor(frame, cv2.COLOR_BGR2YUV_I420)


def _decode_envelope(envelope: bytes) -> tuple[dict[str, object], bytes]:
    header_size = struct.unpack(">I", envelope[:4])[0]
    header = json.loads(envelope[4 : 4 + header_size].decode("utf-8"))
    jpeg_bytes = envelope[4 + header_size :]
    return header, jpeg_bytes


class FirePublisherIntegrationTests(unittest.TestCase):
    def test_http_server_receives_valid_fire_frame_envelope(self) -> None:
        """Local HTTP endpoint receives exact [4B len][JSON][JPEG] envelopes matching Orchestrator/AI schema."""
        received: list[tuple[str, str | None, bytes]] = []
        frame_received = Event()

        class EnvelopeHandler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                length = int(self.headers.get("Content-Length", "0"))
                body = self.rfile.read(length)
                received.append((self.path, self.headers.get("X-MQTT-Topic"), body))
                self.send_response(202)
                self.end_headers()
                frame_received.set()

            def log_message(self, _format: str, *_args: object) -> None:
                return

        server = ThreadingHTTPServer(("127.0.0.1", 0), EnvelopeHandler)
        server_thread = Thread(target=server.serve_forever, daemon=True)
        server_thread.start()
        endpoint = f"http://127.0.0.1:{server.server_address[1]}/fire/frames"

        class HttpRelayClient:
            def publish(
                self, topic: str, payload: bytes, qos: int = 0, retain: bool = False
            ) -> None:
                req = Request(
                    endpoint,
                    data=payload,
                    method="POST",
                    headers={
                        "Content-Type": "application/octet-stream",
                        "X-MQTT-Topic": topic,
                        "X-MQTT-QoS": str(qos),
                        "X-MQTT-Retain": str(retain).lower(),
                    },
                )
                with urlopen(req, timeout=2) as resp:
                    if resp.status >= 400:
                        raise RuntimeError(f"Unexpected HTTP {resp.status}")

        yuv = _bgr_solid_yuv(64, 48, (10, 120, 240))
        manager = Mock()
        manager.get.return_value = yuv
        settings = FirePublisherSettings(enabled=True, sample_fps=5)
        publisher = FireFramePublisher(
            settings,
            {"lobby-cam": {"detect": {"width": 64, "height": 48}}},
            manager,
            HttpRelayClient(),
        )
        try:
            now = time.time()
            timestamps = [now - 0.5, now - 0.25, now]
            for idx, ts in enumerate(timestamps):
                frame_received.clear()
                publisher.enqueue(["lobby-cam", f"seg-{idx}", ts, [], [], []])
                self.assertTrue(frame_received.wait(2))

            self.assertEqual(len(received), 3)
            expected_keys = {
                "schemaVersion",
                "cameraSlug",
                "sourceSessionId",
                "frameId",
                "frameTimestamp",
                "frameWidth",
                "frameHeight",
            }
            session_ids: set[str] = set()
            frame_ids: list[str] = []
            for path, topic, envelope in received:
                self.assertEqual(path, "/fire/frames")
                self.assertEqual(topic, settings.topic)
                self.assertGreaterEqual(len(envelope), 5)
                header_len = struct.unpack(">I", envelope[:4])[0]
                self.assertTrue(2 <= header_len <= 32 * 1024)
                self.assertLess(4 + header_len, len(envelope))

                header, jpeg_bytes = _decode_envelope(envelope)
                self.assertEqual(set(header.keys()), expected_keys)
                self.assertEqual(header["schemaVersion"], 1)
                self.assertEqual(header["cameraSlug"], "lobby-cam")
                self.assertEqual(
                    (header["frameWidth"], header["frameHeight"]), (64, 48)
                )
                UUID(str(header["sourceSessionId"]))
                session_ids.add(str(header["sourceSessionId"]))
                frame_ids.append(str(header["frameId"]))
                ts_str = str(header["frameTimestamp"])
                self.assertTrue(ts_str.endswith("Z"))
                datetime.fromisoformat(ts_str)

                self.assertLessEqual(len(jpeg_bytes), settings.max_bytes)
                self.assertEqual(jpeg_bytes[:2], b"\xff\xd8")
                self.assertEqual(jpeg_bytes[-2:], b"\xff\xd9")
                decoded = cv2.imdecode(
                    np.frombuffer(jpeg_bytes, np.uint8), cv2.IMREAD_COLOR
                )
                self.assertIsNotNone(decoded)
                self.assertEqual(decoded.shape, (48, 64, 3))

            self.assertEqual(len(session_ids), 1)
            self.assertEqual(frame_ids, [f"lobby-cam:{ts:.6f}" for ts in timestamps])
        finally:
            publisher.close()
            server.shutdown()
            server.server_close()

    def test_buffer_isolation_survives_immediate_yuv_mutation_after_enqueue(
        self,
    ) -> None:
        """Mutating owner YUV shared memory right after enqueue() must not corrupt queued frame."""
        blocker_yuv = _bgr_solid_yuv(64, 48, (0, 0, 0))
        shared_red_yuv = _bgr_solid_yuv(64, 48, (0, 0, 255))
        buffers = {"seg-0": blocker_yuv, "seg-1": shared_red_yuv}

        manager = Mock()
        manager.get.side_effect = lambda name, _shape: buffers[name]

        first_started = Event()
        release_first = Event()
        second_published = Event()
        published_jpegs: list[tuple[str, bytes]] = []

        def on_publish(_topic: str, envelope: bytes, **_kwargs: object) -> None:
            header, jpeg_bytes = _decode_envelope(envelope)
            published_jpegs.append((str(header["frameId"]), jpeg_bytes))
            if len(published_jpegs) == 1:
                first_started.set()
                release_first.wait(2)
            else:
                second_published.set()

        client = Mock()
        client.publish.side_effect = on_publish
        publisher = FireFramePublisher(
            FirePublisherSettings(enabled=True, sample_fps=5),
            {"cam-iso": {"detect": {"width": 64, "height": 48}}},
            manager,
            client,
        )
        try:
            now = time.time()
            t0, t1 = now - 0.3, now
            publisher.enqueue(["cam-iso", "seg-0", t0, [], [], []])
            self.assertTrue(first_started.wait(2))

            publisher.enqueue(["cam-iso", "seg-1", t1, [], [], []])
            # Simulate Frigate overwriting/reusing the shared segment immediately after enqueue().
            shared_red_yuv.fill(0)
            release_first.set()

            self.assertTrue(second_published.wait(2))
            self.assertEqual(len(published_jpegs), 2)
            decoded = cv2.imdecode(
                np.frombuffer(published_jpegs[1][1], np.uint8), cv2.IMREAD_COLOR
            )
            self.assertIsNotNone(decoded)
            mean_bgr = decoded.mean(axis=(0, 1))
            self.assertGreater(mean_bgr[2], 200.0)
            self.assertLess(mean_bgr[0], 30.0)
            self.assertEqual(manager.close.call_count, 2)
            manager.delete.assert_not_called()
            manager.cleanup.assert_not_called()
        finally:
            release_first.set()
            publisher.close()

    def test_max_pixels_guard_and_multiframe_burst_keeps_newest_only(self) -> None:
        """Frames exceeding max_pixels are rejected pre-SHM, and burst drops older pending frames."""
        yuv = _bgr_solid_yuv(64, 48, (20, 180, 20))
        manager = Mock()
        manager.get.return_value = yuv

        first_started = Event()
        release_first = Event()
        second_published = Event()
        published_ids: list[str] = []

        def on_publish(_topic: str, envelope: bytes, **_kwargs: object) -> None:
            header, _ = _decode_envelope(envelope)
            published_ids.append(str(header["frameId"]))
            if len(published_ids) == 1:
                first_started.set()
                release_first.wait(2)
            else:
                second_published.set()

        client = Mock()
        client.publish.side_effect = on_publish
        publisher = FireFramePublisher(
            FirePublisherSettings(enabled=True, max_pixels=64 * 48, sample_fps=5),
            {
                "cam_too_big": {"detect": {"width": 80, "height": 48}},
                "cam_ok": {"detect": {"width": 64, "height": 48}},
            },
            manager,
            client,
        )
        try:
            now = time.time()
            publisher.enqueue(["cam_too_big", "oversize-seg", now, [], [], []])
            manager.get.assert_not_called()

            timestamps = [now - 0.85, now - 0.64, now - 0.43, now - 0.22, now]
            publisher.enqueue(["cam_ok", "b0", timestamps[0], [], [], []])
            self.assertTrue(first_started.wait(2))
            for idx, ts in enumerate(timestamps[1:], start=1):
                publisher.enqueue(["cam_ok", f"b{idx}", ts, [], [], []])

            release_first.set()
            self.assertTrue(second_published.wait(2))
            self.assertEqual(
                published_ids,
                [f"cam_ok:{timestamps[0]:.6f}", f"cam_ok:{timestamps[-1]:.6f}"],
            )
            self.assertEqual(manager.get.call_count, 5)
            self.assertEqual(manager.close.call_count, 5)
        finally:
            release_first.set()
            publisher.close()


if __name__ == "__main__":
    unittest.main()
