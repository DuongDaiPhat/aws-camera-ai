import os
import unittest
from unittest.mock import Mock, patch

from bridge import frame_payload, reset_track_stabilizer
from track_stabilizer import TrackStabilizer


class FramePayloadTest(unittest.TestCase):
    def setUp(self):
        reset_track_stabilizer()

    def test_pose_sampling_keeps_five_fps_with_capture_timestamp_jitter(self):
        from bridge import offer_pose_capture

        publisher = Mock()
        schedule = {}
        config = {"detect": {"width": 640, "height": 480}}
        with (
            patch("bridge.MAX_POSE_FPS", 5),
            patch("bridge.read_timestamped_frame", return_value=b"frame"),
        ):
            for i, seconds in enumerate(
                [1000, 1000.199, 1000.401, 1000.599, 1000.801, 1000.999]
            ):
                offer_pose_capture(
                    publisher,
                    Mock(),
                    config,
                    {"camera": "cam", "frameTime": seconds, "objects": [{"id": "p"}]},
                    str(i),
                    schedule,
                )
        self.assertEqual(publisher.offer.call_count, 6)

    def test_pose_sampling_does_not_publish_every_frame_from_ten_fps_source(self):
        from bridge import offer_pose_capture

        publisher = Mock()
        schedule = {}
        config = {"detect": {"width": 640, "height": 480}}
        with (
            patch("bridge.MAX_POSE_FPS", 5),
            patch("bridge.read_timestamped_frame", return_value=b"frame"),
        ):
            for i in range(10):
                offer_pose_capture(
                    publisher,
                    Mock(),
                    config,
                    {
                        "camera": "cam",
                        "frameTime": 1000 + i * 0.1,
                        "objects": [{"id": "p"}],
                    },
                    str(i),
                    schedule,
                )
        self.assertEqual(publisher.offer.call_count, 5)

    def test_publishes_current_person_box_within_max_age(self):
        person = {
            "id": "p1",
            "label": "person",
            "score": 0.95,
            "box": [10, 20, 100, 200],
            "false_positive": False,
            "frame_time": 123.4,
        }
        result = frame_payload(["cam_test", "frame", 123.5, [person], [], []])
        self.assertEqual(
            result,
            {
                "camera": "cam_test",
                "frameTime": 123.5,
                "objects": [
                    {
                        "id": "p1",
                        "label": "person",
                        "score": 0.95,
                        "box": [10, 20, 100, 200],
                        "observedAt": 123.4,
                        "isMoving": False,
                        "sourceSessionId": None,
                        "canonicalTrackId": "p1",
                    }
                ],
            },
        )

    def test_filters_out_stale_person_older_than_max_age(self):
        stale_person = {
            "id": "p_stale",
            "label": "person",
            "score": 0.9,
            "box": [10, 20, 100, 200],
            "false_positive": False,
            "frame_time": 123.1,  # age = 123.5 - 123.1 = 0.4s > 0.25s
        }
        fresh_person = {
            "id": "p_fresh",
            "label": "person",
            "score": 0.92,
            "box": [30, 40, 150, 250],
            "false_positive": False,
            "frame_time": 123.35,  # age = 123.5 - 123.35 = 0.15s <= 0.25s
        }
        result = frame_payload(
            ["cam_test", "frame", 123.5, [stale_person, fresh_person], [], []]
        )
        self.assertEqual(len(result["objects"]), 1)
        self.assertEqual(result["objects"][0]["id"], "p_fresh")
        self.assertEqual(result["objects"][0]["observedAt"], 123.35)

    def test_filters_out_person_missing_frame_time(self):
        missing_time = {
            "id": "p_no_time",
            "label": "person",
            "score": 0.9,
            "box": [10, 20, 100, 200],
            "false_positive": False,
        }
        result = frame_payload(["cam_test", "frame", 123.5, [missing_time], [], []])
        self.assertEqual(result["objects"], [])

    def test_filters_out_future_timestamp(self):
        future_person = {
            "id": "p_future",
            "label": "person",
            "score": 0.9,
            "box": [10, 20, 100, 200],
            "false_positive": False,
            "frame_time": 124.0,  # in the future
        }
        result = frame_payload(["cam_test", "frame", 123.5, [future_person], [], []])
        self.assertEqual(result["objects"], [])

    def test_filters_out_false_positive_ended_other_labels_or_null_box(self):
        base = {
            "id": "p1",
            "label": "person",
            "score": 0.9,
            "box": [1, 2, 3, 4],
            "false_positive": False,
            "frame_time": 123.5,
        }
        objects = [
            {**base, "false_positive": True},
            {**base, "end_time": 123.0},
            {**base, "label": "car"},
            {**base, "box": None},
        ]
        self.assertEqual(
            frame_payload(["cam_test", "frame", 123.5, objects, [], []])["objects"], []
        )

    def test_wellness_motion_requires_explicit_metadata_and_stable_session(self):
        person = {
            "id": "p1",
            "label": "person",
            "score": 0.95,
            "box": [10, 20, 100, 200],
            "false_positive": False,
            "frame_time": 123.4,
            "start_time": 120.123456,
            "motionless_count": 0,
            "stationary": False,
        }
        moving = frame_payload(["cam_test", "frame", 123.5, [person], [], []])[
            "objects"
        ][0]
        self.assertTrue(moving["isMoving"])
        self.assertEqual(moving["sourceSessionId"], "cam_test:120.123456")
        still = frame_payload(
            ["cam_test", "frame", 123.5, [{**person, "stationary": True}], [], []]
        )["objects"][0]
        self.assertFalse(still["isMoving"])
        restarted = frame_payload(
            ["cam_test", "frame", 123.5, [{**person, "start_time": 121.0}], [], []]
        )["objects"][0]
        self.assertNotEqual(moving["sourceSessionId"], restarted["sourceSessionId"])

    def test_same_observed_at_retained_across_newer_frames(self):
        person = {
            "id": "p1",
            "label": "person",
            "score": 0.95,
            "box": [10, 20, 100, 200],
            "false_positive": False,
            "frame_time": 123.4,
        }
        # First frame: frameTime = 123.45, observedAt = 123.4
        res1 = frame_payload(["cam_test", "frame", 123.45, [person], [], []])
        self.assertEqual(res1["objects"][0]["observedAt"], 123.4)

        # Subsequent frame: frameTime advances to 123.55, but person object still has observedAt = 123.4
        res2 = frame_payload(["cam_test", "frame", 123.55, [person], [], []])
        self.assertEqual(res2["frameTime"], 123.55)
        self.assertEqual(res2["objects"][0]["observedAt"], 123.4)

    def test_normalize_box_pixel_and_normalized(self):
        from bridge import normalize_box

        # Pixel coordinates on 1280x720
        box = [72, 128, 360, 640]  # ymin=72, xmin=128, ymax=360, xmax=640
        norm = normalize_box(box, 1280, 720)
        self.assertAlmostEqual(norm["x"], 0.1, places=2)
        self.assertAlmostEqual(norm["y"], 0.1, places=2)
        self.assertAlmostEqual(norm["width"], 0.4, places=2)
        self.assertAlmostEqual(norm["height"], 0.4, places=2)

        # Already normalized
        norm_box = [0.2, 0.3, 0.8, 0.9]
        res = normalize_box(norm_box, 1280, 720)
        self.assertAlmostEqual(res["x"], 0.3, places=2)
        self.assertAlmostEqual(res["y"], 0.2, places=2)
        self.assertAlmostEqual(res["width"], 0.6, places=2)
        self.assertAlmostEqual(res["height"], 0.6, places=2)

    def test_pose_envelope_pack_unpack_roundtrip(self):
        from bridge import (
            build_pose_frame_header,
            pack_pose_frame_envelope,
            unpack_pose_frame_envelope,
        )

        people = [
            {
                "id": "track-1",
                "score": 0.9,
                "box": [10, 20, 100, 200],
                "observedAt": 123.4,
            }
        ]
        header = build_pose_frame_header("cam_living_room", 123.5, people)
        self.assertEqual(header["schemaVersion"], 1)
        self.assertEqual(header["cameraSlug"], "cam_living_room")
        self.assertEqual(len(header["persons"]), 1)
        self.assertEqual(header["persons"][0]["trackId"], "track-1")

        # Prefers canonicalTrackId when track stabilizer provides one
        stabilized_header = build_pose_frame_header(
            "cam_living_room",
            123.5,
            [{**people[0], "id": "track-2", "canonicalTrackId": "track-1"}],
        )
        self.assertEqual(stabilized_header["persons"][0]["trackId"], "track-1")

        fake_jpeg = b"\xff\xd8\xff\xd9"
        envelope = pack_pose_frame_envelope(header, fake_jpeg)
        self.assertGreater(len(envelope), 4)

        unpacked_header, unpacked_jpeg = unpack_pose_frame_envelope(envelope)
        self.assertEqual(unpacked_header["cameraSlug"], "cam_living_room")
        self.assertEqual(unpacked_jpeg, fake_jpeg)

    def test_stationary_person_still_requires_fresh_detection_time(self):
        from bridge import is_valid_person

        base = {
            "label": "person",
            "false_positive": False,
            "box": [1, 2, 3, 4],
            "stationary": True,
            "motionless_count": 100,
            "frame_time": 100.0,
        }
        self.assertTrue(is_valid_person(base, 100.2))
        self.assertFalse(is_valid_person(base, 100.4))
        self.assertFalse(is_valid_person({**base, "frame_time": None}, 100.2))

    def test_exact_named_frame_is_copied_before_closing_without_unlink(self):
        import numpy as np
        from bridge import read_timestamped_frame

        source = np.zeros((720, 640), dtype=np.uint8)
        manager = Mock()
        manager.get.return_value = source
        frame = read_timestamped_frame(manager, "capture-123.4", 640, 480)
        manager.get.assert_called_once_with("capture-123.4", (720, 640))
        manager.close.assert_called_once_with("capture-123.4")
        manager.delete.assert_not_called()
        source[:] = 255
        self.assertEqual(int(frame.max()), 0)
        manager.get.return_value = None
        self.assertIsNone(read_timestamped_frame(manager, "expired-frame", 640, 480))

    def test_encoding_queue_drops_oldest_without_blocking_metadata(self):
        from bridge import PoseFramePublisher

        publisher = PoseFramePublisher(Mock())
        for i in range(3):
            publisher.offer({"frameTime": i}, b"frame", str(i))
        self.assertEqual(publisher.queue.qsize(), 2)
        self.assertEqual(publisher.queue.get_nowait()[2], "1")
        self.assertEqual(publisher.queue.get_nowait()[2], "2")
        self.assertNotEqual(publisher.session_id, PoseFramePublisher(Mock()).session_id)

    def test_track_stabilizer_preserves_canonical_id_across_brief_drop_and_id_switch(
        self,
    ):
        def make_person(pid, box, score, t):
            return {
                "id": pid,
                "label": "person",
                "score": score,
                "box": box,
                "false_positive": False,
                "frame_time": t,
            }

        res1 = frame_payload(
            [
                "cam_lr",
                "f1",
                100.0,
                [make_person("t1", [100, 100, 200, 350], 0.9, 100.0)],
                [],
                [],
            ]
        )
        self.assertEqual(res1["objects"][0]["canonicalTrackId"], "t1")

        # Brief occlusion: person drops for 1s
        res2 = frame_payload(["cam_lr", "f2", 101.0, [], [], []])
        self.assertEqual(res2["objects"], [])

        # Frigate re-detects same person with a new track id t2
        res3 = frame_payload(
            [
                "cam_lr",
                "f3",
                101.5,
                [make_person("t2", [108, 102, 208, 352], 0.88, 101.5)],
                [],
                [],
            ]
        )
        self.assertEqual(res3["objects"][0]["id"], "t2")
        self.assertEqual(res3["objects"][0]["canonicalTrackId"], "t1")

        # Subsequent drop + low-score Stage 2 re-association
        frame_payload(["cam_lr", "f4", 102.0, [], [], []])
        res5 = frame_payload(
            [
                "cam_lr",
                "f5",
                102.4,
                [make_person("t3", [125, 108, 225, 358], 0.55, 102.4)],
                [],
                [],
            ]
        )
        self.assertEqual(res5["objects"][0]["id"], "t3")
        self.assertEqual(res5["objects"][0]["canonicalTrackId"], "t1")

    def test_track_stabilizer_handles_zero_gap_switch_and_expiry(self):
        stabilizer = TrackStabilizer(max_lost_seconds=15.0)
        p1 = [{"id": "a1", "box": [50, 50, 150, 300], "score": 0.9}]
        self.assertEqual(stabilizer.update("cam1", 10.0, p1), ["a1"])

        # Immediate ID switch with 0 empty frames in between
        p2 = [{"id": "a2", "box": [55, 52, 155, 302], "score": 0.85}]
        self.assertEqual(stabilizer.update("cam1", 10.2, p2), ["a1"])

        # Disappears for > 15s -> expired, gets fresh canonicalTrackId
        self.assertEqual(stabilizer.update("cam1", 11.0, []), [])
        p3 = [{"id": "a3", "box": [55, 52, 155, 302], "score": 0.9}]
        self.assertEqual(stabilizer.update("cam1", 27.0, p3), ["a3"])

    def test_default_stabilizer_gap_matches_twenty_second_spatial_reid_window(self):
        stabilizer = TrackStabilizer()

        def person(key):
            return [{"id": key, "box": [50, 50, 150, 300], "score": 0.9}]

        self.assertEqual(stabilizer.update("cam1", 10, person("a")), ["a"])
        stabilizer.update("cam1", 11, [])
        self.assertEqual(stabilizer.update("cam1", 29.9, person("b")), ["a"])
        stabilizer.update("cam1", 30, [])
        self.assertEqual(stabilizer.update("cam1", 50, person("c")), ["c"])

    def test_track_stabilizer_tailgating_and_camera_isolation(self):
        stabilizer = TrackStabilizer()
        # Person A is active; Person B enters close behind Person A -> must NOT steal A's canonical id
        c1 = stabilizer.update(
            "cam1",
            10.0,
            [{"id": "person_a", "box": [100, 50, 220, 350], "score": 0.92}],
        )
        self.assertEqual(c1, ["person_a"])

        c2 = stabilizer.update(
            "cam1",
            10.2,
            [
                {"id": "person_a", "box": [102, 50, 222, 350], "score": 0.91},
                {"id": "person_b", "box": [110, 55, 230, 355], "score": 0.89},
            ],
        )
        self.assertEqual(c2, ["person_a", "person_b"])

        # Different camera with same box is completely isolated
        c_other_cam = stabilizer.update(
            "cam2",
            10.2,
            [{"id": "cam2_p1", "box": [102, 50, 222, 350], "score": 0.91}],
        )
        self.assertEqual(c_other_cam, ["cam2_p1"])

    def test_track_stabilizer_env_flag_can_disable_canonical_track_id(self):
        person = {
            "id": "p1",
            "label": "person",
            "score": 0.95,
            "box": [10, 20, 100, 200],
            "false_positive": False,
            "frame_time": 123.4,
        }
        with patch.dict(os.environ, {"FRIGATE_TRACK_STABILIZER_ENABLED": "false"}):
            result = frame_payload(["cam_test", "frame", 123.5, [person], [], []])
        self.assertNotIn("canonicalTrackId", result["objects"][0])
        self.assertEqual(result["objects"][0]["id"], "p1")

    def test_track_stabilizer_two_disappeared_tracks_match_one_to_one(self):
        stabilizer = TrackStabilizer()
        first = stabilizer.update(
            "cam1",
            10.0,
            [
                {"id": "left", "box": [50, 50, 150, 300], "score": 0.9},
                {"id": "right", "box": [500, 50, 600, 300], "score": 0.9},
            ],
        )
        self.assertEqual(first, ["left", "right"])

        # Both drop briefly
        self.assertEqual(stabilizer.update("cam1", 10.5, []), [])

        # Both return in reversed order with switched Frigate IDs
        returned = stabilizer.update(
            "cam1",
            11.0,
            [
                {"id": "new_right", "box": [505, 52, 605, 302], "score": 0.88},
                {"id": "new_left", "box": [54, 52, 154, 302], "score": 0.87},
            ],
        )
        self.assertEqual(returned, ["right", "left"])

    def test_track_stabilizer_reset_camera_eviction_rewind_same_id_and_lost_cap(self):
        from track_stabilizer import _box_iou, _predict_box, _TrackState

        # Zero-area / non-overlapping IoU and clamped dt velocity prediction
        self.assertEqual(_box_iou([0, 0, 0, 0], [0, 0, 10, 10]), 0.0)
        self.assertEqual(_box_iou([0, 0, 10, 10], [20, 20, 30, 30]), 0.0)
        predicted = _predict_box(
            _TrackState("c1", "r1", [0.0, 0.0, 10.0, 10.0], 0.9, 1.0, vx=2.0, vy=3.0),
            frame_time=10.0,
        )
        self.assertEqual(predicted, [6.0, 9.0, 16.0, 19.0])

        stabilizer = TrackStabilizer(max_cameras=2, max_lost_tracks_per_camera=2)
        stabilizer.update(
            "cam1", 100.0, [{"id": "t1", "box": [10, 10, 50, 100], "score": 0.9}]
        )
        stabilizer.update(
            "cam2", 100.0, [{"id": "t2", "box": [10, 10, 50, 100], "score": 0.9}]
        )
        # Evicts oldest camera (cam1) when cam3 arrives
        stabilizer.update(
            "cam3", 100.0, [{"id": "t3", "box": [10, 10, 50, 100], "score": 0.9}]
        )
        self.assertNotIn("cam1", stabilizer._cameras)

        # reset(camera="cam2") removes only cam2
        stabilizer.reset("cam2")
        self.assertNotIn("cam2", stabilizer._cameras)
        self.assertIn("cam3", stabilizer._cameras)

        # Same raw_id returning from lost reuses canonical_id
        stabilizer.update("cam3", 100.5, [])
        self.assertEqual(
            stabilizer.update(
                "cam3", 101.0, [{"id": "t3", "box": [12, 12, 52, 102], "score": 0.9}]
            ),
            ["t3"],
        )

        # Exceeding max_lost_tracks_per_camera=2 evicts oldest lost track
        stabilizer.update(
            "cam3",
            102.0,
            [
                {"id": "a", "box": [0, 0, 40, 80], "score": 0.9},
                {"id": "b", "box": [200, 0, 240, 80], "score": 0.9},
                {"id": "c", "box": [400, 0, 440, 80], "score": 0.9},
            ],
        )
        stabilizer.update("cam3", 102.5, [])
        self.assertLessEqual(len(stabilizer._cameras["cam3"].lost), 2)

        # Timestamp rewind > 60s clears active & lost state
        stabilizer.update(
            "cam3", 10.0, [{"id": "after_rewind", "box": [0, 0, 40, 80], "score": 0.9}]
        )
        self.assertEqual(
            list(stabilizer._cameras["cam3"].active.keys()), ["after_rewind"]
        )
        self.assertEqual(stabilizer._cameras["cam3"].lost, {})

    def test_track_stabilizer_greedy_contention_and_stage2_non_match(self):
        stabilizer = TrackStabilizer()
        self.assertEqual(
            stabilizer.update(
                "cam1",
                10.0,
                [{"id": "lost1", "box": [100, 100, 200, 300], "score": 0.9}],
            ),
            ["lost1"],
        )
        self.assertEqual(stabilizer.update("cam1", 10.5, []), [])
        # Two detections compete for same lost track (greedy match contention) plus one distant detection (stage2 non-match)
        ids = stabilizer.update(
            "cam1",
            11.0,
            [
                {"id": "cand_best", "box": [100, 100, 200, 300], "score": 0.95},
                {"id": "cand_overlap", "box": [110, 105, 210, 305], "score": 0.92},
                {"id": "far_away", "box": [900, 500, 950, 600], "score": 0.5},
            ],
        )
        self.assertEqual(ids, ["lost1", "cand_overlap", "far_away"])

    def test_normalize_box_pack_unpack_and_frame_manager_edge_cases(self):
        from bridge import (
            MAX_ENVELOPE_BYTES,
            MAX_HEADER_BYTES,
            normalize_box,
            offer_pose_capture,
            pack_pose_frame_envelope,
            read_timestamped_frame,
            unpack_pose_frame_envelope,
        )

        # Empty/short box, zero frame dims, and clamping
        self.assertEqual(
            normalize_box([]), {"x": 0.0, "y": 0.0, "width": 1.0, "height": 1.0}
        )
        clamped = normalize_box([-10, -20, 800, 1500], 0, 0)
        self.assertEqual(clamped, {"x": 0.0, "y": 0.0, "width": 1.0, "height": 1.0})

        # Envelope boundary validations
        with self.assertRaises(ValueError):
            pack_pose_frame_envelope({"pad": "x" * (MAX_HEADER_BYTES + 10)}, b"")
        with self.assertRaises(ValueError):
            pack_pose_frame_envelope({"ok": True}, b"x" * MAX_ENVELOPE_BYTES)
        with self.assertRaises(ValueError):
            unpack_pose_frame_envelope(b"123")
        with self.assertRaises(ValueError):
            unpack_pose_frame_envelope(b"\x00\x00\x01\x00{}")

        # Invalid frame dimensions skip manager entirely
        manager = Mock()
        for w, h in [(0, 480), (640, 0), (641, 480), (640, 481)]:
            self.assertIsNone(read_timestamped_frame(manager, "f", w, h))
        manager.get.assert_not_called()

        # offer_pose_capture early exits: no objects, unknown detect shape, expired frame
        publisher = Mock()
        schedule = {}
        offer_pose_capture(
            publisher,
            manager,
            {"detect": {"width": 640, "height": 480}},
            {"camera": "c", "frameTime": 1.0, "objects": []},
            "f",
            schedule,
        )
        offer_pose_capture(
            publisher,
            manager,
            {"detect": {}},
            {"camera": "c", "frameTime": 1.0, "objects": [{"id": "1"}]},
            "f",
            schedule,
        )
        with patch("bridge.read_timestamped_frame", return_value=None):
            offer_pose_capture(
                publisher,
                manager,
                {"detect": {"width": 640, "height": 480}},
                {"camera": "c", "frameTime": 1.0, "objects": [{"id": "1"}]},
                "f",
                schedule,
            )
        publisher.offer.assert_not_called()
        self.assertEqual(schedule, {})

    def test_pose_frame_publisher_worker_encodes_publishes_and_handles_edge_cases(self):
        import queue
        import time

        import numpy as np
        from bridge import PoseFramePublisher, unpack_pose_frame_envelope

        client = Mock()
        publisher = PoseFramePublisher(client)

        # Inner queue.Full branch on offer()
        mock_queue = Mock()
        mock_queue.put_nowait.side_effect = [queue.Full(), queue.Full()]
        publisher.queue = mock_queue
        publisher.offer({"frameTime": 1.0}, b"f", "frame-full")
        mock_queue.get_nowait.assert_called_once()

        # Real queue + background thread test
        publisher = PoseFramePublisher(client)
        publisher.start()
        try:
            now = time.time()
            # 1. Stale frame skipped
            publisher.offer(
                {"camera": "cam1", "frameTime": now - 10.0, "objects": []},
                np.zeros((360, 320), dtype=np.uint8),
                "stale",
            )
            # 2. Valid I420 frame published with xyxy -> yxyx conversion
            valid_metadata = {
                "camera": "cam1",
                "frameTime": now,
                "objects": [
                    {
                        "id": "p1",
                        "canonicalTrackId": "canon-1",
                        "box": [32, 24, 160, 120],
                        "observedAt": now,
                    }
                ],
            }
            publisher.offer(
                valid_metadata, np.full((360, 320), 128, dtype=np.uint8), "fresh"
            )

            deadline = time.time() + 2.0
            while client.publish.call_count == 0 and time.time() < deadline:
                time.sleep(0.02)
            self.assertEqual(client.publish.call_count, 1)
            payload = client.publish.call_args.args[1]
            header, jpeg = unpack_pose_frame_envelope(payload)
            self.assertEqual(header["frameId"], f"fresh:{now}")
            self.assertEqual(header["persons"][0]["trackId"], "canon-1")
            self.assertGreater(len(jpeg), 0)

            # 3. cv2.imencode returning False logs warning and skips publish
            with patch("cv2.imencode", return_value=(False, None)):
                publisher.offer(
                    {"camera": "cam1", "frameTime": time.time(), "objects": []},
                    np.zeros((360, 320), dtype=np.uint8),
                    "bad-encode",
                )
                time.sleep(0.1)

            # 4. Stale check after encode (second time.time() call exceeds MAX_BRIDGE_FRAME_AGE_SECONDS)
            base_t = time.time()
            with patch(
                "bridge.time.time", side_effect=[base_t, base_t + 5.0, base_t + 5.0]
            ):
                publisher.offer(
                    {"camera": "cam1", "frameTime": base_t, "objects": []},
                    np.zeros((360, 320), dtype=np.uint8),
                    "stale-after-encode",
                )
                time.sleep(0.1)

            # 5. Exception inside worker (e.g. bad frame shape -> cv2.error) is caught gracefully
            publisher.offer(
                {"camera": "cam1", "frameTime": time.time(), "objects": []},
                np.zeros((3, 3), dtype=np.uint8),
                "bad-shape",
            )
            time.sleep(0.1)
            self.assertEqual(client.publish.call_count, 1)
        finally:
            publisher.close()

    def test_main_loop_processes_valid_stale_invalid_and_cleans_up(self):
        import json
        import signal
        import sys
        import time
        import types
        from unittest.mock import mock_open

        import bridge

        now = time.time()
        valid_msg = json.dumps(
            [
                "cam_lr",
                "shm-1",
                now,
                [
                    {
                        "id": "p1",
                        "label": "person",
                        "score": 0.9,
                        "box": [10, 20, 100, 200],
                        "false_positive": False,
                        "frame_time": now,
                    }
                ],
                [],
                [],
            ]
        )
        stale_msg = json.dumps(["cam_lr", "shm-old", now - 10.0, [], [], []])

        fake_socket = Mock()
        fake_socket.poll.side_effect = [0, 1, 1, 1]
        fake_socket.recv_string.side_effect = [
            f"detection/video {valid_msg}",
            f"detection/video {stale_msg}",
            "detection/video {not-json",
        ]
        fake_context = Mock()
        fake_context.socket.return_value = fake_socket

        fake_zmq = types.SimpleNamespace(
            SUB=1, RCVHWM=2, SUBSCRIBE=3, Context=Mock(return_value=fake_context)
        )
        mqtt_clients = [Mock(), Mock()]
        fake_mqtt = types.SimpleNamespace(Client=Mock(side_effect=mqtt_clients))
        fake_yaml = types.SimpleNamespace(
            safe_load=Mock(
                return_value={
                    "mqtt": {
                        "host": "broker",
                        "port": 1883,
                        "user": "u",
                        "password": "p",
                    },
                    "cameras": {"cam_lr": {"detect": {"width": 640, "height": 480}}},
                }
            )
        )
        fake_fire_pub = Mock()
        fake_fire_mod = types.SimpleNamespace(
            FireFramePublisher=Mock(return_value=fake_fire_pub),
            FirePublisherSettings=types.SimpleNamespace(
                from_env=Mock(return_value=types.SimpleNamespace(enabled=True))
            ),
        )
        fake_shm_mod = types.SimpleNamespace(
            SharedMemoryFrameManager=Mock(return_value=Mock())
        )
        fake_frigate_util = types.SimpleNamespace(image=fake_shm_mod)
        fake_frigate = types.SimpleNamespace(util=fake_frigate_util)

        handlers = {}

        def capture_signal(sig, fn):
            handlers[sig] = fn

        fake_pose_pub = Mock()
        call_idx = 0

        def poll_with_stop(_timeout):
            nonlocal call_idx
            call_idx += 1
            if call_idx == 1:
                return 0
            if call_idx in (2, 3):
                return 1
            handlers[signal.SIGTERM](signal.SIGTERM, None)
            return 1

        fake_socket.poll.side_effect = poll_with_stop

        with (
            patch.dict(
                sys.modules,
                {
                    "paho": types.SimpleNamespace(
                        mqtt=types.SimpleNamespace(client=fake_mqtt)
                    ),
                    "paho.mqtt": types.SimpleNamespace(client=fake_mqtt),
                    "paho.mqtt.client": fake_mqtt,
                    "yaml": fake_yaml,
                    "zmq": fake_zmq,
                    "fire_publisher": fake_fire_mod,
                    "frigate": fake_frigate,
                    "frigate.util": fake_frigate_util,
                    "frigate.util.image": fake_shm_mod,
                },
            ),
            patch("builtins.open", mock_open(read_data="mqtt: {}")),
            patch.object(bridge, "FRIGATE_POSE_FRAMES_ENABLED", True),
            patch.object(bridge, "PoseFramePublisher", return_value=fake_pose_pub),
            patch.object(bridge, "offer_pose_capture") as mock_offer_pose,
            patch("bridge.signal.signal", side_effect=capture_signal),
        ):
            bridge.main()

        for mc in mqtt_clients:
            mc.username_pw_set.assert_called_once_with("u", "p")
            mc.connect.assert_called_once_with("broker", 1883)
            mc.loop_start.assert_called_once()
            mc.loop_stop.assert_called_once()
            mc.disconnect.assert_called_once()
        mqtt_clients[0].publish.assert_called_once()
        mock_offer_pose.assert_called_once()
        self.assertEqual(fake_fire_pub.enqueue.call_count, 1)
        fake_pose_pub.start.assert_called_once()
        fake_pose_pub.close.assert_called_once()
        fake_fire_pub.close.assert_called_once()
        fake_socket.close.assert_called_once_with(linger=0)
        fake_context.term.assert_called_once()

        # Also exercise FRIGATE_POSE_FRAMES_ENABLED=False and fire_settings.enabled=False
        fake_socket2 = Mock()
        fake_socket2.poll.side_effect = lambda _t: (
            handlers[signal.SIGINT](signal.SIGINT, None),
            0,
        )[1]
        fake_context2 = Mock()
        fake_context2.socket.return_value = fake_socket2
        fake_zmq2 = types.SimpleNamespace(
            SUB=1, RCVHWM=2, SUBSCRIBE=3, Context=Mock(return_value=fake_context2)
        )
        fake_mqtt2 = types.SimpleNamespace(Client=Mock(side_effect=[Mock(), Mock()]))
        fake_yaml2 = types.SimpleNamespace(
            safe_load=Mock(return_value={"mqtt": {"host": "broker"}, "cameras": {}})
        )
        fake_fire_pub2 = Mock()
        fake_fire_mod2 = types.SimpleNamespace(
            FireFramePublisher=Mock(return_value=fake_fire_pub2),
            FirePublisherSettings=types.SimpleNamespace(
                from_env=Mock(return_value=types.SimpleNamespace(enabled=False))
            ),
        )
        with (
            patch.dict(
                sys.modules,
                {
                    "paho": types.SimpleNamespace(
                        mqtt=types.SimpleNamespace(client=fake_mqtt2)
                    ),
                    "paho.mqtt": types.SimpleNamespace(client=fake_mqtt2),
                    "paho.mqtt.client": fake_mqtt2,
                    "yaml": fake_yaml2,
                    "zmq": fake_zmq2,
                    "fire_publisher": fake_fire_mod2,
                },
            ),
            patch("builtins.open", mock_open(read_data="mqtt: {}")),
            patch.object(bridge, "FRIGATE_POSE_FRAMES_ENABLED", False),
            patch("bridge.signal.signal", side_effect=capture_signal),
        ):
            bridge.main()
        fake_fire_pub2.close.assert_called_once()


if __name__ == "__main__":
    unittest.main()
