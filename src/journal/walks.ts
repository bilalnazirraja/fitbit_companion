// Walks and runs: what you tell the journal about the ones your tracker recorded (a workout,
// everyday walking at the mall, or not a walk at all; different times or distance), and the ones
// you add yourself when it missed them.
import { randomBytes } from "node:crypto";
import { InputError } from "./entries.ts";

export const WALK_KINDS = ["walk", "run"] as const;
export type WalkKind = (typeof WALK_KINDS)[number];
/** A workout counts towards stamina; everyday walking (shops, errands) only towards steps. */
export const WALK_TAGS = ["workout", "everyday", "hidden"] as const;
export type WalkTag = (typeof WALK_TAGS)[number];

export interface WalkEntry {
  id: string;
  /** "tracker": your changes to a walk the tracker recorded. "manual": one you added. */
  source: "tracker" | "manual";
  /** null: as the tracker recorded it. */
  kind: WalkKind | null;
  /** null: the default (runs and walks you started count as workouts; others wait for you). */
  tag: WalkTag | null;
  /** Everyday walking: where, e.g. "Mall". */
  label: string | null;
  /** null: the tracker's times. */
  startedAt: number | null;
  endedAt: number | null;
  /** null: the tracker's distance, or one worked out from your steps. */
  distanceKm: number | null;
  utcOffsetMinutes: number;
  createdAt: number;
  updatedAt: number;
}

const MIN = 60_000;

/**
 * Applies the fields present in `body` (only those) to the walk. `tracker` is the walk as the
 * tracker recorded it, when the id is one of its walks; without either, a new walk is added.
 */
export function parseWalk(body: unknown, now: number, existing: WalkEntry | undefined, tracker: { id: string } | null): WalkEntry {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const source = tracker ? "tracker" : "manual";
  const next: WalkEntry = existing
    ? { ...existing }
    : {
        id: tracker?.id ?? `w_${randomBytes(6).toString("hex")}`,
        source,
        kind: null,
        tag: null,
        label: null,
        startedAt: null,
        endedAt: null,
        distanceKm: null,
        utcOffsetMinutes: 0,
        createdAt: now,
        updatedAt: now,
      };

  if ("kind" in b) {
    if (b.kind !== null && !WALK_KINDS.includes(b.kind as WalkKind)) throw new InputError("Pick walk or run.");
    next.kind = (b.kind as WalkKind | null) ?? null;
  }
  if ("tag" in b) {
    if (b.tag !== null && !WALK_TAGS.includes(b.tag as WalkTag)) throw new InputError("Pick workout, everyday walking or not a walk.");
    next.tag = (b.tag as WalkTag | null) ?? null;
  }
  if (source === "manual" && next.tag === "hidden") throw new InputError("Delete a walk you added rather than hiding it.");
  if ("label" in b) {
    next.label = typeof b.label === "string" ? b.label.replace(/\s+/g, " ").trim().slice(0, 30) || null : null;
  }
  if (next.tag !== "everyday") next.label = null;

  if ("startedAt" in b || "endedAt" in b) {
    if (b.startedAt === null && b.endedAt === null && source === "tracker") {
      next.startedAt = null;
      next.endedAt = null;
    } else {
      const start = Number(b.startedAt);
      const end = Number(b.endedAt);
      if (!Number.isFinite(start) || !Number.isFinite(end)) throw new InputError("Enter when you started and finished.");
      if (end - start < MIN) throw new InputError("A walk should last at least a minute. Check the times.");
      if (end - start > 12 * 60 * MIN) throw new InputError("That's more than 12 hours. Check the times.");
      if (start > now + 60 * MIN) throw new InputError("That start time is in the future.");
      if (start < Date.UTC(2015, 0, 1)) throw new InputError("Check the date.");
      next.startedAt = Math.round(start);
      next.endedAt = Math.round(end);
    }
  }
  if ("distanceKm" in b) {
    if (b.distanceKm === null || b.distanceKm === "") next.distanceKm = null;
    else {
      const km = Number(b.distanceKm);
      if (!Number.isFinite(km) || km < 0.01 || km > 300) throw new InputError("Distance should be in km, between 0.01 and 300.");
      next.distanceKm = Math.round(km * 1000) / 1000;
    }
  }
  if ("utcOffsetMinutes" in b) {
    const offset = Number(b.utcOffsetMinutes);
    next.utcOffsetMinutes = Number.isFinite(offset) && Math.abs(offset) <= 14 * 60 ? Math.round(offset) : 0;
  }
  if (source === "manual") {
    if (next.startedAt === null || next.endedAt === null) throw new InputError("Enter when you started and finished.");
    next.kind ??= "walk";
  }
  next.updatedAt = now;
  return next;
}

/** A change to a tracker's walk that changes nothing, so it needn't be kept. */
export function isUnchanged(e: WalkEntry): boolean {
  return e.source === "tracker" && e.kind === null && e.tag === null && e.startedAt === null && e.distanceKm === null;
}
