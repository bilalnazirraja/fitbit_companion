// Everyday activity from the tracker, from a start date onwards: steps, time spent sitting, and the
// walks and runs it recorded (with their heart rate). The last few days are fetched again on every
// sync because the tracker uploads late; older days are kept as they are.
import type { ActivityBatch, HrSample, Recording, Stretch, WearableProvider } from "../model.ts";
import { coverage } from "./hr.ts";
import { mergeSamples } from "./merge.ts";
import { groupOverlapping } from "./wearable-sync.ts";

const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
/** Days fetched again on every sync: the tracker can upload a day or two late. */
const REFETCH_DAYS = 3;
/**
 * Bumped when days are worked out differently, so the last month is fetched again. 2: steps from
 * one source a day (a phone's count was being added to the tracker's).
 */
export const ACTIVITY_VERSION = 2;
/** Days fetched again after such a change. */
const REDO_DAYS = 30;
/** Days of steps and sitting kept. */
const KEEP_DAYS = 400;
/** A walk's heart rate that still hasn't reached the cloud after this long isn't coming. */
const HR_GRACE_MS = 2 * DAY;

export interface DayActivity {
  date: string;
  /** Whole-day steps; null when the tracker sent none that day. */
  steps: number | null;
  /** Sitting stretches with sleep taken out, as [from, to] minutes after local midnight. */
  sits: [number, number][];
}

export interface ActivityData {
  /** ACTIVITY_VERSION when these days were worked out. */
  version?: number;
  /** First local date kept (YYYY-MM-DD). */
  since: string;
  syncedAt: number;
  /** Oldest first. */
  days: DayActivity[];
  /** Walks and runs the tracker recorded, oldest first. */
  walks: Recording[];
  /** Who counted the steps, and anything else that counted them too but was left out. */
  stepSources?: { used: string[]; ignored: string[] };
}

/** A walk's time window when it isn't the tracker's: times you changed, or a walk you added. */
export interface WalkWindow {
  id: string;
  start: number;
  end: number;
}

export interface ActivitySyncOptions {
  now: number;
  /** Where the very first sync starts (YYYY-MM-DD). */
  since: string;
  windows?: WalkWindow[];
  /** Don't start new downloads after this time (epoch ms). */
  deadline?: number;
  log?: (msg: string) => void;
}

export interface ActivitySyncResult {
  activity: ActivityData;
  /** Steps per minute (minutes with steps only) by local date, for the days fetched now. */
  stepMinutes: Record<string, [number, number][]>;
  heartRate: HrSample[];
  fetched: string[];
  /** UTC days (YYYY-MM-DD) whose heart rate changed. */
  changedDays: string[];
  /** Walks still waiting for heart rate because the deadline was reached. */
  pending: number;
}

const WALKS = new Set(["WALK", "WALKING", "POWER_WALKING", "TREADMILL_WALK", "INCLINE_WALK", "NORDIC_WALKING", "HIKING"]);
const RUNS = new Set(["RUN", "RUNNING", "TRAIL_RUN", "TREADMILL", "TREADMILL_RUN", "INCLINE_RUN", "JOGGING"]);

/** Walk or run, from the tracker's exercise type; null for everything else. */
export function walkKind(type: string): "walk" | "run" | null {
  const t = type.toUpperCase().replace(/^EXERCISE_TYPE_/, "");
  return WALKS.has(t) ? "walk" : RUNS.has(t) ? "run" : null;
}

export async function syncActivity(
  provider: WearableProvider,
  previous: ActivityData | null,
  hr: { heartRate: HrSample[]; fetched: string[] },
  opts: ActivitySyncOptions,
): Promise<ActivitySyncResult> {
  const log = opts.log ?? (() => {});
  const outOfTime = () => opts.deadline !== undefined && Date.now() > opts.deadline;
  const since = previous?.since ?? opts.since;
  // Today, wherever you are: local dates run up to 14 hours ahead of UTC.
  const toDate = day(opts.now + 14 * HOUR);
  // Days worked out the old way are fetched again, back to a month.
  const redo = Boolean(previous) && previous!.version !== ACTIVITY_VERSION;
  const recent = day(opts.now - (redo ? REDO_DAYS : REFETCH_DAYS) * DAY);
  const fromDate = previous && recent > since ? recent : since;

  let days = previous?.days ?? [];
  let stepMinutes: Record<string, [number, number][]> = {};
  let stepSources = previous?.stepSources;
  if (provider.activity) {
    log(`Steps and sitting time ${fromDate} to ${toDate}`);
    // From the day before: a sit (or sleep) that started that evening runs on into the first day.
    const dayBefore = day(Date.parse(fromDate) - DAY);
    const fresh = summariseDays(await provider.activity(dayBefore, toDate), fromDate, toDate);
    const before = new Map(days.filter((d) => !redo || d.date < fromDate).map((d) => [d.date, d]));
    if (fresh.stepSources.used.length > 0) stepSources = fresh.stepSources;
    for (const d of fresh.days) {
      const old = before.get(d.date);
      // A part that didn't come back this time (e.g. a permission left unticked) keeps what was there.
      before.set(d.date, { date: d.date, steps: d.steps ?? old?.steps ?? null, sits: fresh.hasSitting ? d.sits : (old?.sits ?? []) });
    }
    const oldest = day(opts.now - KEEP_DAYS * DAY);
    days = [...before.values()].filter((d) => d.date >= since && d.date >= oldest).sort((a, b) => a.date.localeCompare(b.date));
    stepMinutes = fresh.stepMinutes;
  }

  // Walks and runs: what the tracker has since `fromDate` replaces what was kept for that span.
  const from = Date.parse(fromDate) - 14 * HOUR;
  const found = (await provider.recordings({ from, to: opts.now + HOUR })).filter((r) => walkKind(r.type) !== null);
  const walks = [...(previous?.walks ?? []).filter((w) => w.start < from), ...found]
    .filter((w) => w.start >= Date.parse(since) - 14 * HOUR)
    .sort((a, b) => a.start - b.start);
  log(`Found ${found.length} walk(s) or run(s) since ${fromDate}.`);

  // Heart rate for every walk and run, over its own times or the ones you set.
  const override = new Map((opts.windows ?? []).map((w) => [w.id, w]));
  const windows: WalkWindow[] = walks.map((w) => override.get(w.id) ?? { id: w.id, start: w.start, end: w.end });
  for (const w of opts.windows ?? []) if (!walks.some((x) => x.id === w.id)) windows.push(w);
  const done = new Set(hr.fetched);
  const jobs = windows
    .map((w) => ({ key: `act:${w.id}@${w.start}-${w.end}`, window: w, range: { from: w.start - 2 * MIN, to: w.end + 2 * MIN } }))
    .filter((j) => !done.has(j.key) && j.window.start >= Date.parse(since) - 14 * HOUR);
  const groups = groupOverlapping(jobs);
  let heartRate = hr.heartRate;
  const changedDays = new Set<string>();
  let pending = 0;
  for (const [i, g] of groups.entries()) {
    if (outOfTime()) {
      pending = groups.slice(i).reduce((n, rest) => n + rest.jobs.length, 0);
      log(`Out of time: ${pending} walk(s) left for the next sync.`);
      break;
    }
    const samples = await provider.heartRate(g.range);
    heartRate = mergeSamples(heartRate, samples);
    for (let t = g.range.from; t <= g.range.to; t += DAY) changedDays.add(day(t));
    changedDays.add(day(g.range.to));
    for (const j of g.jobs) {
      // Heart rate that hasn't reached the cloud yet is asked for again next time.
      if (coverage(samples, j.window.start, j.window.end) >= 0.3 || opts.now - j.window.end > HR_GRACE_MS) done.add(j.key);
    }
  }

  return {
    activity: { version: ACTIVITY_VERSION, since, syncedAt: opts.now, days, walks, ...(stepSources ? { stepSources } : {}) },
    stepMinutes,
    heartRate,
    fetched: [...done],
    changedDays: [...changedDays],
    pending,
  };
}

/**
 * Days from one batch: steps per day, and sitting with sleep cut out, split at local midnight.
 * Steps come from one source a day, never several added up: a phone in your pocket counts the
 * same steps as the tracker on your wrist. The tracker wins; without one, whoever counted most.
 */
export function summariseDays(
  batch: ActivityBatch,
  fromDate: string,
  toDate: string,
): {
  days: DayActivity[];
  stepMinutes: Record<string, [number, number][]>;
  hasSitting: boolean;
  stepSources: { used: string[]; ignored: string[] };
} {
  const inRange = (date: string) => date >= fromDate && date <= toDate;
  const perDay = new Map<string, Map<string, { wearable: boolean; minutes: Map<number, number> }>>();
  for (const s of batch.steps) {
    if (!inRange(s.date)) continue;
    let sources = perDay.get(s.date);
    if (!sources) perDay.set(s.date, (sources = new Map()));
    const key = s.source ?? "";
    let src = sources.get(key);
    if (!src) sources.set(key, (src = { wearable: Boolean(s.wearable), minutes: new Map() }));
    // The same minute twice from one source is one minute.
    src.minutes.set(s.t, Math.max(src.minutes.get(s.t) ?? 0, s.count));
  }
  const steps = new Map<string, number>();
  const stepMinutes: Record<string, [number, number][]> = {};
  const used = new Set<string>();
  const seen = new Set<string>();
  const total = (src: { minutes: Map<number, number> }) => [...src.minutes.values()].reduce((a, c) => a + c, 0);
  for (const [date, sources] of perDay) {
    const [key, chosen] = [...sources].sort(([, a], [, b]) => Number(b.wearable) - Number(a.wearable) || total(b) - total(a))[0];
    used.add(key);
    for (const k of sources.keys()) seen.add(k);
    steps.set(date, total(chosen));
    const minutes = [...chosen.minutes].filter(([, c]) => c > 0).sort((a, b) => a[0] - b[0]);
    if (minutes.length > 0) stepMinutes[date] = minutes;
  }

  const sits = new Map<string, [number, number][]>();
  for (const piece of subtract(union(batch.sitting), union(batch.sleep))) {
    for (const [date, a, b] of byLocalDay(piece)) {
      if (!inRange(date) || b - a < 1) continue;
      const list = sits.get(date) ?? [];
      list.push([a, b]);
      sits.set(date, list);
    }
  }
  const dates = [...new Set([...steps.keys(), ...sits.keys()])].sort();
  return {
    days: dates.map((date) => ({ date, steps: steps.has(date) ? steps.get(date)! : null, sits: sits.get(date) ?? [] })),
    stepMinutes,
    hasSitting: batch.sitting.length > 0,
    stepSources: { used: [...used].filter(Boolean), ignored: [...seen].filter((k) => k && !used.has(k)) },
  };
}

/** Overlapping stretches merged into one. */
function union(list: Stretch[]): Stretch[] {
  const out: Stretch[] = [];
  for (const s of [...list].sort((a, b) => a.start - b.start)) {
    const last = out[out.length - 1];
    if (last && s.start <= last.end) last.end = Math.max(last.end, s.end);
    else out.push({ ...s });
  }
  return out;
}

/** What's left of `from` once every stretch in `cut` is taken out. */
function subtract(from: Stretch[], cut: Stretch[]): Stretch[] {
  const out: Stretch[] = [];
  for (const s of from) {
    let pieces = [s];
    for (const c of cut) {
      if (c.end <= s.start || c.start >= s.end) continue;
      pieces = pieces.flatMap((p) => {
        if (c.end <= p.start || c.start >= p.end) return [p];
        const left = { ...p, end: Math.min(p.end, c.start) };
        const right = { ...p, start: Math.max(p.start, c.end) };
        return [left, right].filter((x) => x.end > x.start);
      });
    }
    out.push(...pieces);
  }
  return out;
}

/** A stretch cut at local midnight: [date, from, to] in minutes after that date's midnight. */
function byLocalDay(s: Stretch): [string, number, number][] {
  const shift = s.utcOffsetMinutes * MIN;
  const out: [string, number, number][] = [];
  let t = s.start + shift;
  const end = s.end + shift;
  while (t < end) {
    const date = day(t);
    const midnight = Date.parse(date);
    const stop = Math.min(end, midnight + DAY);
    out.push([date, Math.round((t - midnight) / MIN), Math.round((stop - midnight) / MIN)]);
    t = stop;
  }
  return out;
}

const day = (t: number) => new Date(t).toISOString().slice(0, 10);
