"""Verify inferred subsets against independently indexed live collections."""

import argparse
import json
import os
import uuid
from contextlib import suppress
from pathlib import Path

import boto3
from botocore.config import Config

ROOT = Path(__file__).resolve().parents[2]
DATA = ROOT / "docs/test/REKOGNITION_2026-11-22/data"
PRIVATE = ROOT / "artifacts/rekognition-eval-2026-11-22/enrollment"
MATCH_THRESHOLD = 90.0
BOUNDARY_TOLERANCE = 1.5


def parse_args():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--data-dir",
        type=Path,
        default=DATA,
        help="Directory containing labeled-scores.json and default outputs.",
    )
    parser.add_argument(
        "--output",
        type=Path,
        default=None,
        help="Output JSONL path (defaults to <data-dir>/subset-live-verification.jsonl).",
    )
    parser.add_argument(
        "--summary-output",
        type=Path,
        default=None,
        help="Summary JSON path (defaults to <data-dir>/subset-live-summary.json).",
    )
    parser.add_argument(
        "--profile",
        default=os.environ.get("AWS_PROFILE"),
        help="Optional AWS CLI profile name.",
    )
    parser.add_argument(
        "--region",
        default=os.environ.get("AWS_REGION"),
        help="AWS region (defaults to AWS_REGION env var).",
    )
    return parser.parse_args()


def compute_diagnostics(expected, actual):
    """Compute exact classification match and QA/ML boundary diagnostics."""
    classification_matches = (actual is not None and actual >= MATCH_THRESHOLD) == (
        expected is not None and expected >= MATCH_THRESHOLD
    )
    both_numeric = expected is not None and actual is not None
    presence_mismatch = (expected is None) != (actual is None)
    score_delta = round(abs(actual - expected), 4) if both_numeric else None
    borderline_flip = (
        not classification_matches
        and both_numeric
        and abs(expected - MATCH_THRESHOLD) <= BOUNDARY_TOLERANCE
        and abs(actual - expected) <= BOUNDARY_TOLERANCE
    )
    within_tolerance = (
        score_delta <= BOUNDARY_TOLERANCE if both_numeric else not presence_mismatch
    )
    return {
        "classificationMatches": classification_matches,
        "scoreDelta": score_delta,
        "presenceMismatch": presence_mismatch,
        "borderlineBoundaryFlip": borderline_flip,
        "withinTolerance": within_tolerance,
    }


def main():
    args = parse_args()
    region = args.region or os.environ["AWS_REGION"]
    data_dir = args.data_dir if args.data_dir.is_absolute() else ROOT / args.data_dir
    output = (
        (args.output if args.output.is_absolute() else ROOT / args.output)
        if args.output
        else data_dir / "subset-live-verification.jsonl"
    )
    summary_output = (
        (
            args.summary_output
            if args.summary_output.is_absolute()
            else ROOT / args.summary_output
        )
        if args.summary_output
        else data_dir / "subset-live-summary.json"
    )
    output.parent.mkdir(parents=True, exist_ok=True)
    summary_output.parent.mkdir(parents=True, exist_ok=True)

    session = boto3.Session(profile_name=args.profile, region_name=region)
    rek = session.client(
        "rekognition",
        config=Config(
            connect_timeout=5,
            read_timeout=30,
            retries={"total_max_attempts": 3, "mode": "standard"},
        ),
    )
    samples = json.loads((data_dir / "labeled-scores.json").read_text(encoding="utf-8"))
    done = (
        {
            (r["subset"], r["sampleId"], r["faceIndex"])
            for r in [
                json.loads(line)
                for line in output.read_text(encoding="utf-8").splitlines()
                if line.strip()
            ]
        }
        if output.exists()
        else set()
    )
    for angles in [[0], [0, 3, 4]]:
        subset = "-".join(map(str, angles))
        collection = "camerai-s4-dev-owner-" + str(
            uuid.uuid5(uuid.NAMESPACE_URL, "face-eval-20261122-subset-" + subset)
        )
        # Recreate each subset collection cleanly so repeated runs never accumulate duplicate face vectors.
        with suppress(rek.exceptions.ResourceNotFoundException):
            rek.delete_collection(CollectionId=collection)
        rek.create_collection(CollectionId=collection)
        for angle in angles:
            rek.index_faces(
                CollectionId=collection,
                Image={
                    "Bytes": (PRIVATE / f"normalized-original-{angle}.jpg").read_bytes()
                },
                ExternalImageId=f"angle-{angle}",
                MaxFaces=1,
                QualityFilter="AUTO",
            )
        for sample in samples:
            key = (subset, sample["sampleId"], sample["faceIndex"])
            if key in done:
                continue
            available = [
                sample["scores"]["original"][i]
                for i in angles
                if sample["scores"]["original"][i] is not None
            ]
            expected = max(available) if available else None
            actual, request_id = None, None
            if sample["cropFaceCount"] == 1:
                response = rek.search_faces_by_image(
                    CollectionId=collection,
                    Image={"Bytes": (ROOT / sample["cropPath"]).read_bytes()},
                    FaceMatchThreshold=0,
                    MaxFaces=100,
                    QualityFilter="NONE",
                )
                matches = response.get("FaceMatches", [])
                actual = matches[0]["Similarity"] if matches else None
                request_id = response["ResponseMetadata"]["RequestId"]
            diag = compute_diagnostics(expected, actual)
            row = {
                "subset": subset,
                "collection": collection,
                "sampleId": sample["sampleId"],
                "faceIndex": sample["faceIndex"],
                "target": sample["target"],
                "expectedSimilarity": expected,
                "actualSimilarity": actual,
                "known": actual is not None and actual >= MATCH_THRESHOLD,
                "requestId": request_id,
                **diag,
            }
            with output.open("a", encoding="utf-8") as f:
                f.write(json.dumps(row) + "\n")
        print("Verified live collection", subset, flush=True)
    rows = [
        json.loads(line)
        for line in output.read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]
    classification_mismatches = [r for r in rows if not r["classificationMatches"]]
    borderline_flips = [r for r in rows if r.get("borderlineBoundaryFlip")]
    non_borderline_mismatches = [
        r
        for r in rows
        if not r["classificationMatches"] and not r.get("borderlineBoundaryFlip")
    ]
    deltas = [r["scoreDelta"] for r in rows if r.get("scoreDelta") is not None]
    within_tolerance_count = sum(
        1
        for r in rows
        if (r.get("scoreDelta") is not None and r["scoreDelta"] <= BOUNDARY_TOLERANCE)
        or (r["expectedSimilarity"] is None and r["actualSimilarity"] is None)
    )
    presence_mismatch_count = sum(
        1
        for r in rows
        if (r["expectedSimilarity"] is None) != (r["actualSimilarity"] is None)
    )
    summary = {
        "rows": len(rows),
        "threshold": MATCH_THRESHOLD,
        "tolerance": BOUNDARY_TOLERANCE,
        "maxScoreDelta": max(deltas) if deltas else None,
        "withinToleranceCount": within_tolerance_count,
        "presenceMismatchCount": presence_mismatch_count,
        "classificationMismatches": classification_mismatches,
        "borderlineBoundaryFlips": borderline_flips,
        "nonBorderlineMismatches": non_borderline_mismatches,
    }
    summary_output.write_text(json.dumps(summary, indent=2), encoding="utf-8")
    print(
        json.dumps(
            {
                "rows": len(rows),
                "mismatches": len(classification_mismatches),
                "borderlineBoundaryFlips": len(borderline_flips),
                "nonBorderlineMismatches": len(non_borderline_mismatches),
                "maxScoreDelta": summary["maxScoreDelta"],
                "withinToleranceCount": within_tolerance_count,
            }
        )
    )


if __name__ == "__main__":
    main()
