import type { DetectedPerson } from '../debug/PersonBoxLayer';
import type { DetectionFrame } from './detection-timeline';

type Detection = DetectionFrame['detections'][number];

interface Geometry {
  cx: number;
  cy: number;
  width: number;
  height: number;
}

interface Track {
  detection: Detection;
  target: Geometry;
  display: Geometry;
  confidence: number;
  lastSeen: number;
  lastRendered: number;
  targetUpdatedAt: number;
  snapPending: boolean;
  isMoving: boolean;
  prevDx: number;
  prevDy: number;
  vx: number;
  vy: number;
  consecutiveDirectionalMoves: number;
}

export interface PersonBoxFit {
  width: number;
  height: number;
}

export const TRACK_HOLD_MS = 650;
export const STREAM_STALE_MS = 1000;
const ORIGINAL_BOX_FIT: PersonBoxFit = { width: 1, height: 1 };
const MAX_TRACK_SPEED = 2.5;
const MAX_LEAD_SECONDS = 0.4;
const LEAD_FADE_START_MS = 280;
const LEAD_FADE_END_MS = 520;

function geometry(box: number[]): Geometry {
  return {
    cx: (box[1] + box[3]) / 2,
    cy: (box[0] + box[2]) / 2,
    width: Math.max(0.001, box[3] - box[1]),
    height: Math.max(0.001, box[2] - box[0]),
  };
}

function overlap(a: number[], b: number[]): number {
  const intersection =
    Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1])) *
    Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0]));
  const area = (box: number[]) => (box[3] - box[1]) * (box[2] - box[0]);
  return intersection / Math.max(area(a) + area(b) - intersection, Number.EPSILON);
}

/**
 * Score candidate track for matching an unmatched detection.
 * Considers IoU, center distance normalized by person scale, and area ratio.
 * Gating conditions prevent merging two distinct people or matching distant objects.
 */
function scoreCandidateMatch(
  detGeom: Geometry,
  detBox: number[],
  track: Track,
): { score: number; valid: boolean } {
  const candGeom = track.target;
  const candBox = track.detection.box;
  const iou = overlap(detBox, candBox);

  const centerDist = Math.hypot(detGeom.cx - candGeom.cx, detGeom.cy - candGeom.cy);
  const detDiag = Math.hypot(detGeom.width, detGeom.height);
  const candDiag = Math.hypot(candGeom.width, candGeom.height);
  const scale = Math.max(detDiag, candDiag, 0.05);
  const normalizedDist = centerDist / scale;

  const detArea = detGeom.width * detGeom.height;
  const candArea = candGeom.width * candGeom.height;
  const areaRatio = Math.max(detArea, candArea) / Math.max(Math.min(detArea, candArea), 1e-4);

  // Gating criteria:
  // 1. High IoU (>= 0.10) OR
  // 2. Center distance is within adaptive gate AND area ratio is reasonable (0.4 .. 2.5)
  const isAdaptiveNear = normalizedDist <= 1.4 && centerDist <= 0.35 && areaRatio <= 2.5;
  const valid = iou >= 0.1 || isAdaptiveNear;

  if (!valid) {
    return { score: -Infinity, valid: false };
  }

  const score = iou * 3 - normalizedDist - Math.abs(1 - areaRatio) * 0.3;
  return { score, valid: true };
}

function updateTrackTarget(
  track: Track,
  detection: Detection,
  frameTime: number,
  renderTime: number,
): { action: 'UPDATE' | 'DUPLICATE'; lastSeenBefore: number; lastSeenAfter: number } {
  const lastSeenBefore = track.lastSeen;
  const newObservedAt = detection.observedAt !== undefined ? detection.observedAt : frameTime;
  const currentObservedAt =
    track.detection.observedAt !== undefined ? track.detection.observedAt : track.lastSeen;

  if (newObservedAt <= currentObservedAt) {
    // Duplicate or older observation: do not advance lastSeen, do not restart smoothing
    return { action: 'DUPLICATE', lastSeenBefore, lastSeenAfter: track.lastSeen };
  }

  const raw = geometry(detection.box);
  const obsDtMs = newObservedAt - currentObservedAt;
  const dx = raw.cx - track.target.cx;
  const dy = raw.cy - track.target.cy;
  const movement = Math.hypot(dx, dy);
  const displayLag = Math.hypot(raw.cx - track.display.cx, raw.cy - track.display.cy);
  const personScale = Math.max(0.01, Math.min(raw.width, raw.height));
  const dot = dx * track.prevDx + dy * track.prevDy;
  const sameDirection = dot > 0;
  const reverseDirection = dot < 0;
  const snapThreshold = Math.min(0.032, personScale * 0.12);
  const moveThreshold = Math.min(0.022, personScale * 0.1);
  const validVelocityInterval = obsDtMs >= 40 && obsDtMs <= 650;

  const wasSustained = track.consecutiveDirectionalMoves >= 2;
  if (sameDirection && movement > 0.008 && validVelocityInterval) {
    track.consecutiveDirectionalMoves += 1;
    const clampSpeed = (v: number) => Math.max(-MAX_TRACK_SPEED, Math.min(MAX_TRACK_SPEED, v));
    const instVx = clampSpeed((dx / obsDtMs) * 1000);
    const instVy = clampSpeed((dy / obsDtMs) * 1000);
    const blend = track.consecutiveDirectionalMoves >= 2 ? 0.75 : 1;
    track.vx = track.vx * (1 - blend) + instVx * blend;
    track.vy = track.vy * (1 - blend) + instVy * blend;
  } else if (movement <= 0.008 || reverseDirection || !validVelocityInterval) {
    track.consecutiveDirectionalMoves = 0;
    track.vx = 0;
    track.vy = 0;
  } else {
    track.consecutiveDirectionalMoves = 1;
    const clampSpeed = (v: number) => Math.max(-MAX_TRACK_SPEED, Math.min(MAX_TRACK_SPEED, v));
    track.vx = clampSpeed((dx / obsDtMs) * 1000);
    track.vy = clampSpeed((dy / obsDtMs) * 1000);
  }

  const sustainedMotion = track.consecutiveDirectionalMoves >= 2;
  const continuedMotion = sameDirection && displayLag > Math.min(0.018, personScale * 0.08);
  // Snap sudden starts/reversals immediately; let sustained motion glide at 60 FPS with fast tau.
  if (!sustainedMotion) {
    track.snapPending ||= movement > snapThreshold || continuedMotion;
  } else {
    track.snapPending = false;
  }
  // Keep fast zero-deadband settling when decelerating out of velocity lead so the box lands cleanly on target.
  track.isMoving =
    sustainedMotion ||
    wasSustained ||
    movement > snapThreshold ||
    (!reverseDirection && (movement > moveThreshold || sameDirection));
  if (movement > 0.001) {
    track.prevDx = dx;
    track.prevDy = dy;
  }
  track.target.cx = raw.cx;
  track.target.cy = raw.cy;
  track.target.width = raw.width;
  track.target.height = raw.height;
  track.confidence += (detection.confidence - track.confidence) * 0.3;
  track.detection = detection;
  track.lastSeen = newObservedAt;
  track.targetUpdatedAt = renderTime;

  return { action: 'UPDATE', lastSeenBefore, lastSeenAfter: track.lastSeen };
}

function softLimit(value: number, limit: number): number {
  if (limit <= 0) return 0;
  return limit * Math.tanh(value / limit);
}

function resolveGoalGeometry(track: Track, renderNow: number, pipelineAgeMs: number): Geometry {
  if (track.consecutiveDirectionalMoves < 2) {
    return track.target;
  }
  const elapsedMs = Math.max(0, renderNow - track.targetUpdatedAt);
  if (elapsedMs >= LEAD_FADE_END_MS) {
    return track.target;
  }
  const decay =
    elapsedMs <= LEAD_FADE_START_MS
      ? 1
      : (LEAD_FADE_END_MS - elapsedMs) / (LEAD_FADE_END_MS - LEAD_FADE_START_MS);
  const boundedPipelineMs = Math.max(0, Math.min(300, pipelineAgeMs));
  // Smooth asymptotic lead never hits a hard wall mid-frame (prevents freeze-then-jump stuttering).
  const rawLeadSec = (elapsedMs + boundedPipelineMs) / 1000;
  const leadSec = MAX_LEAD_SECONDS * (1 - Math.exp(-rawLeadSec / MAX_LEAD_SECONDS)) * decay;
  const maxLeadX = Math.min(0.32, track.target.width * 0.65);
  const maxLeadY = Math.min(0.22, track.target.height * 0.45);
  const leadX = softLimit(track.vx * leadSec, maxLeadX);
  const leadY = softLimit(track.vy * leadSec, maxLeadY);
  return {
    cx: Math.max(
      track.target.width / 2,
      Math.min(1 - track.target.width / 2, track.target.cx + leadX),
    ),
    cy: Math.max(
      track.target.height / 2,
      Math.min(1 - track.target.height / 2, track.target.cy + leadY),
    ),
    width: track.target.width,
    height: track.target.height,
  };
}

/**
 * Single-layer render smoothing with scale-aware deadband and adaptive time-constant.
 * Single/reversed jumps snap on the next draw; sustained multi-frame motion glides at 60 FPS
 * on a monotonic render clock with crisp 18ms tau so late frames never freeze animation.
 * When stationary/oscillating, detector jitter is absorbed by scale-aware deadband and slow tau (110ms).
 */
function animateTrack(track: Track, renderNow: number, pipelineAgeMs: number): void {
  const goal = resolveGoalGeometry(track, renderNow, pipelineAgeMs);
  if (track.snapPending) {
    track.display = { ...goal };
    track.snapPending = false;
    track.lastRendered = renderNow;
    return;
  }
  const dt = Math.max(0, Math.min(renderNow - track.lastRendered, 100));
  if (dt === 0) return;

  const dist = Math.hypot(goal.cx - track.display.cx, goal.cy - track.display.cy);
  const scale = Math.max(0.01, Math.min(goal.width, goal.height));
  const relativeMovement = dist / scale;

  // Crisp 18ms tau keeps sustained motion snappy while smoothing 60 FPS frames between detections.
  const tauPos = track.isMoving
    ? 18
    : relativeMovement > 0.25
      ? 18
      : relativeMovement > 0.1
        ? 35
        : 110;
  const alphaPos = 1 - Math.exp(-dt / tauPos);

  const errorX = goal.cx - track.display.cx;
  const errorY = goal.cy - track.display.cy;
  // Scale-aware deadband only when stationary so moving boxes never trail behind the target
  const deadbandPos = track.isMoving ? 0 : Math.max(0.003, Math.min(0.012, scale * 0.04));
  const adjX = Math.abs(errorX) <= deadbandPos ? 0 : errorX - Math.sign(errorX) * deadbandPos;
  const adjY = Math.abs(errorY) <= deadbandPos ? 0 : errorY - Math.sign(errorY) * deadbandPos;

  track.display.cx += adjX * alphaPos;
  track.display.cy += adjY * alphaPos;

  // Single-layer size smoothing with deadband only while stationary
  const errorW = goal.width - track.display.width;
  const errorH = goal.height - track.display.height;
  const tauSize = track.isMoving ? 22 : Math.abs(errorW) > track.display.width * 0.25 ? 45 : 150;
  const alphaSize = 1 - Math.exp(-dt / tauSize);

  const deadbandW = track.isMoving ? 0 : Math.max(0.004, track.display.width * 0.04);
  const deadbandH = track.isMoving ? 0 : Math.max(0.004, track.display.height * 0.04);
  const adjW = Math.abs(errorW) <= deadbandW ? 0 : errorW - Math.sign(errorW) * deadbandW;
  const adjH = Math.abs(errorH) <= deadbandH ? 0 : errorH - Math.sign(errorH) * deadbandH;

  track.display.width += adjW * alphaSize;
  track.display.height += adjH * alphaSize;

  track.lastRendered = renderNow;
}

function isValidDetection(item: Detection): boolean {
  return Boolean(
    item.id &&
    item.label === 'person' &&
    item.box.length === 4 &&
    item.box.every(Number.isFinite) &&
    item.box[3] > item.box[1] &&
    item.box[2] > item.box[0],
  );
}

function findBestCandidateTrack(
  detection: Detection,
  detGeom: Geometry,
  tracks: Map<string, Track>,
  matchedTracks: Set<Track>,
): { key: string; track: Track } | null {
  let bestKey: string | null = null;
  let bestTrack: Track | null = null;
  let bestScore = -Infinity;

  for (const [candidateKey, candidate] of tracks) {
    if (matchedTracks.has(candidate)) continue;
    const { score, valid } = scoreCandidateMatch(detGeom, detection.box, candidate);
    if (valid && score > bestScore) {
      bestScore = score;
      bestKey = candidateKey;
      bestTrack = candidate;
    }
  }

  return bestTrack && bestKey ? { key: bestKey, track: bestTrack } : null;
}

export class LivePersonTracker {
  private readonly tracks = new Map<string, Track>();
  private frameTime = -Infinity;

  clear(): void {
    this.tracks.clear();
    this.frameTime = -Infinity;
  }

  private processFrameDetections(frame: DetectionFrame, renderTime: number): void {
    const detections = frame.detections.filter(isValidDetection);
    const matchedTracks = new Set<Track>();
    const unmatched = this.matchExactDetections(
      detections,
      frame.frameTime,
      renderTime,
      matchedTracks,
    );
    this.associateCandidateDetections(unmatched, frame.frameTime, renderTime, matchedTracks);
    this.evictStaleTracks(frame.frameTime, matchedTracks);
  }

  private matchExactDetections(
    detections: Detection[],
    frameTime: number,
    renderTime: number,
    matchedTracks: Set<Track>,
  ): Detection[] {
    const unmatched: Detection[] = [];
    for (const detection of detections) {
      const id = detection.id!;
      const track = this.tracks.get(id);
      if (track && !matchedTracks.has(track)) {
        updateTrackTarget(track, detection, frameTime, renderTime);
        matchedTracks.add(track);
      } else {
        unmatched.push(detection);
      }
    }
    return unmatched;
  }

  private associateCandidateDetections(
    unmatchedDetections: Detection[],
    frameTime: number,
    renderTime: number,
    matchedTracks: Set<Track>,
  ): void {
    for (const detection of unmatchedDetections) {
      const id = detection.id!;
      const detGeom = geometry(detection.box);
      const matchedCandidate = findBestCandidateTrack(
        detection,
        detGeom,
        this.tracks,
        matchedTracks,
      );

      if (matchedCandidate) {
        const isReassociate = matchedCandidate.key !== id;
        if (isReassociate) {
          this.tracks.delete(matchedCandidate.key);
          this.tracks.set(id, matchedCandidate.track);
        }
        updateTrackTarget(matchedCandidate.track, detection, frameTime, renderTime);
        matchedTracks.add(matchedCandidate.track);
      } else {
        const initial = geometry(detection.box);
        const obsAt = detection.observedAt !== undefined ? detection.observedAt : frameTime;
        const created: Track = {
          detection,
          target: { ...initial },
          display: { ...initial },
          confidence: detection.confidence,
          lastSeen: obsAt,
          lastRendered: renderTime,
          targetUpdatedAt: renderTime,
          snapPending: false,
          isMoving: false,
          prevDx: 0,
          prevDy: 0,
          vx: 0,
          vy: 0,
          consecutiveDirectionalMoves: 0,
        };
        this.tracks.set(id, created);
        matchedTracks.add(created);
      }
    }
  }

  private evictStaleTracks(frameTime: number, _matchedTracks: Set<Track>): void {
    for (const [id, track] of this.tracks) {
      if (frameTime - track.lastSeen > TRACK_HOLD_MS) {
        this.tracks.delete(id);
      }
    }
  }

  update(frames: DetectionFrame[], renderTime?: number): void {
    for (const frame of frames) {
      if (frame.frameTime <= this.frameTime) continue;
      this.frameTime = frame.frameTime;
      this.processFrameDetections(frame, renderTime ?? frame.frameTime);
    }
  }

  get(
    now: number,
    fit: PersonBoxFit = ORIGINAL_BOX_FIT,
    pipelineAgeMs = 0,
    renderNow?: number,
  ): DetectedPerson[] {
    if (now - this.frameTime > STREAM_STALE_MS) {
      this.tracks.clear();
      return [];
    }
    const animationNow = renderNow ?? now;
    const people: DetectedPerson[] = [];
    for (const [id, track] of this.tracks) {
      if (now - track.lastSeen > TRACK_HOLD_MS) {
        this.tracks.delete(id);
        continue;
      }
      animateTrack(track, animationNow, pipelineAgeMs);
      const box = track.display;
      const fitWidth = Number.isFinite(fit.width) && fit.width > 0 ? Math.min(1, fit.width) : 1;
      const fitHeight = Number.isFinite(fit.height) && fit.height > 0 ? Math.min(1, fit.height) : 1;
      const fittedWidth = box.width * fitWidth;
      const fittedHeight = box.height * fitHeight;
      people.push({
        id: track.detection.id,
        label: track.detection.label,
        confidence: track.confidence,
        x: Math.max(0, Math.min(1 - fittedWidth, box.cx - fittedWidth / 2)),
        y: Math.max(0, Math.min(1 - fittedHeight, box.cy - fittedHeight / 2)),
        width: fittedWidth,
        height: fittedHeight,
      });
    }
    return people;
  }
}
