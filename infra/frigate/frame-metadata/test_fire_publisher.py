"""Full-frame transport works without persons and never owns Frigate segments."""

import json
import os
import struct
import time
import unittest
from threading import Event
from unittest.mock import Mock, patch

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


if __name__ == "__main__":
    unittest.main()
