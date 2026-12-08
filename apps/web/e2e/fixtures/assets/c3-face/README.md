# Cluster 3 E2E Synthetic Test Assets (`c3-face`)

Only clean, programmatically generated non-PII files live in this directory:

- `invalid-note.txt` — Plain text file for negative non-image upload checks (`400 INVALID_IMAGE`).
- `corrupt-image.jpg` — JPEG header prefix followed by truncated invalid bytes (`400 INVALID_IMAGE`).
- `no-face-blank.png` — Valid 80×60 solid-color PNG containing no face (`422 NO_FACE_DETECTED`).
- `bva-sample-1.png` .. `bva-sample-5.png` — Valid 80×60 solid-color PNGs for 0..5 upload boundary checks.

For live Staging AWS Rekognition enrollment tests (`E2E-C3-001`..`004`, `E2E-C3-008`), the spec resolves a single-face image path in order:

1. `process.env.E2E_KNOWN_FACE_IMAGE_PATH`
2. `artifacts/newman/fixtures/face-valid.png`
3. `docs/test/FACE_TEST6_2026-11-23/evidence/crops/TC02-no-glasses-final-1795410461.084077-hx9jgm-r1.png`
