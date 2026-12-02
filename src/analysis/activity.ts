// Everyday activity as the dashboard shows it: steps and sitting per day, and every walk and run
// with distance, pace, heart rate and effort per km (heartbeats above resting for each km, which
// drops as stamina improves). Walks only count towards stamina when you call them workouts.
import type { WalkEntry, WalkKind } from "../journal/walks.ts";
import type { DailyContext, HrSample, Recording } from "../model.ts";
import { walkKind, type ActivityData } from "../sync/activity-sync.ts";
import { downsample, percentile, slice } from "../sync/hr.ts";
import { ASSUMED_RESTING_HR, hrStats, type HrStats } from "./matches.ts";

const MIN = 60_000;

export interface WalkSplit {
  /** "Km 3" (or "Mile 3"). */
  label: string;
  sec: number;
  distanceM: number | null;
  /** Average heart rate over the split. */
  hr: number | null;
}

export interface WalkView {
  id: string;
  kind: WalkKind;
  /** auto: the tracker spotted it. started: you started it in the app. manual: you added it here. */
  origin: "auto" | "started" | "manual";
  /** review: a walk the tracker spotted, waiting for you to say what it was. */
  tag: "workout" | "everyday" | "review" | "hidden";
  /** For walks to review: what it looks like from its pace and stops. */
  suggestion: "workout" | "everyday" | null;
  /** Everyday walking: where, e.g. "Mall". */
  label: string | null;
  name: string;
  startedAt: number;
  endedAt: number;
  utcOffsetMinutes: number;
  minutes: number;
  /** Time moving, without pauses (the tracker's, while its times are kept). */
  activeMinutes: number | null;
  distanceKm: number | null;
  /** Where the distance came from: the tracker, you, or your steps × your usual stride. */
  distanceFrom: "tracker" | "you" | "steps" | null;
  steps: number | null;
  paceSecPerKm: number | null;
  cadenceSpm: number | null;
  elevationM: number | null;
  vo2max: number | null;
  calories: number | null;
  hasGps: boolean;
  hr: HrStats | null;
  restingHr: number;
  /** Heartbeats above resting for each km. Lower means fitter. */
  beatsPerKm: number | null;
  splits: WalkSplit[];
  /** As a match's chart: heart rate [seconds from the start, bpm], splits and pauses as [from, to] seconds. */
  chart: { start: number; end: number; hr: [number, number][]; segments: [number, number][]; names: string[]; rests: [number, number][] } | null;
  /** You changed its times. */
  edited: boolean;
  /** The tracker's own start and stop, for walks it recorded. */
  recorded: [number, number] | null;
  /** Recorded during this logged match, so it counts as part of it. */
  partOf: string | null;
}

export interface DayView {
  date: string;
  /** Whole-day steps; null when the tracker sent none. */
  steps: number | null;
  /** Steps in walks and runs that count as workouts. */
  workoutSteps: number;
  sitMinutes: number;
  longestSit: number;
  /** Sits as long as your goal or longer. */
  longSits: number;
  /** [from, to] minutes after local midnight. */
  sits: [number, number][];
}

export interface ActivityView {
  since: string | null;
  syncedAt: number | null;
  /** No sit longer than this, in minutes. */
  sitGoalMin: number;
  /** Who counted your steps, and what else counted them too but was left out (not added on top). */
  stepSources: { used: string[]; ignored: string[] } | null;
  /** Oldest first. */
  days: DayView[];
  /** Newest first. */
  walks: WalkView[];
}

export interface ActivityInput {
  activity: ActivityData | null;
  entries: Record<string, WalkEntry>;
  /** Steps per minute ([start of minute, steps]) by local date, for days with walks. */
  stepMinutes: Record<string, [number, number][]>;
  heartRate: HrSample[];
  daily: DailyContext[];
  hrMax: number | null;
  sitGoalMin: number;
  /** Your logged matches: a walk recorded during one is part of it. */
  matches: { id: string; startedAt: number; endedAt: number | null }[];
}

interface Context extends ActivityInput {
  restingOn: Map<string, number>;
  typicalResting: number | null;
  /** Your usual metres per step, from the tracker's walks and runs. */
  stride: Record<WalkKind, number | null>;
}

export function buildActivity(input: ActivityInput): ActivityView | null {
  const manual = Object.values(input.entries).filter((e) => e.source === "manual");
  if (!input.activity && manual.length === 0) return null;
  const tracked = input.activity?.walks ?? [];
  const resting = input.daily.map((d) => d.restingHr).filter((v): v is number => typeof v === "number");
  const ctx: Context = {
    ...input,
    restingOn: new Map(input.daily.filter((d) => d.restingHr).map((d) => [d.date, d.restingHr!])),
    typicalResting: resting.length > 0 ? Math.round(percentile(resting, 0.5)) : null,
    stride: { walk: strideOf(tracked, "walk"), run: strideOf(tracked, "run") },
  };
  const walks = [...tracked.map((r) => walkView(ctx, r, input.entries[r.id])), ...manual.map((e) => walkView(ctx, null, e))].sort(
    (a, b) => b.startedAt - a.startedAt,
  );

  const workoutSteps = new Map<string, number>();
  for (const w of walks) {
    if (w.tag !== "workout" || w.partOf || !w.steps) continue;
    const date = localDate(w.startedAt, w.utcOffsetMinutes);
    workoutSteps.set(date, (workoutSteps.get(date) ?? 0) + w.steps);
  }
  const days = (input.activity?.days ?? []).map((d): DayView => {
    const lengths = d.sits.map(([a, b]) => b - a);
    return {
      date: d.date,
      steps: d.steps,
      workoutSteps: workoutSteps.get(d.date) ?? 0,
      sitMinutes: lengths.reduce((a, m) => a + m, 0),
      longestSit: lengths.length > 0 ? Math.max(...lengths) : 0,
      longSits: lengths.filter((m) => m >= input.sitGoalMin).length,
      sits: d.sits,
    };
  });
  return {
    since: input.activity?.since ?? null,
    syncedAt: input.activity?.syncedAt ?? null,
    sitGoalMin: input.sitGoalMin,
    stepSources: input.activity?.stepSources ?? null,
    days,
    walks,
  };
}

/** Local dates whose minute-by-minute steps the walks need (to recount after their times change). */
export function walkDates(activity: ActivityData | null, entries: Record<string, WalkEntry>): string[] {
  const dates = new Set<string>();
  const add = (start: number, end: number, offset: number) => {
    dates.add(localDate(start, offset));
    dates.add(localDate(end, offset));
  };
  for (const r of activity?.walks ?? []) {
    const e = entries[r.id];
    add(r.start, r.end, r.utcOffsetMinutes);
    if (e?.startedAt != null && e.endedAt != null) add(e.startedAt, e.endedAt, r.utcOffsetMinutes);
  }
  for (const e of Object.values(entries)) {
    if (e.source === "manual" && e.startedAt !== null && e.endedAt !== null) add(e.startedAt, e.endedAt, e.utcOffsetMinutes);
  }
  return [...dates].sort();
}

function walkView(ctx: Context, r: Recording | null, e: WalkEntry | undefined): WalkView {
  const kind: WalkKind = e?.kind ?? (r ? walkKind(r.type) : null) ?? "walk";
  const start = e?.startedAt ?? r!.start;
  const end = e?.endedAt ?? r!.end;
  const offset = r?.utcOffsetMinutes ?? e?.utcOffsetMinutes ?? 0;
  const edited = Boolean(r && (start !== r.start || end !== r.end));
  const origin: WalkView["origin"] = !r ? "manual" : startedInApp(r) ? "started" : "auto";
  const minutes = (end - start) / MIN;
  const moving = !edited && r?.summary.activeMs ? r.summary.activeMs / MIN : null;

  // Steps: the tracker's own count, unless you changed the times; then counted minute by minute.
  const counted = minuteSteps(ctx.stepMinutes, start, end, offset);
  const trackerSteps = r?.summary.steps ?? null;
  const steps = !edited && trackerSteps !== null ? trackerSteps : (counted ?? trackerSteps);

  // Distance: yours; else the tracker's, scaled by how the minute-by-minute steps changed with the
  // times; else your steps × your stride.
  let distanceKm: number | null = null;
  let distanceFrom: WalkView["distanceFrom"] = null;
  if (e?.distanceKm != null) {
    distanceKm = e.distanceKm;
    distanceFrom = "you";
  } else if (r?.summary.distanceM) {
    const before = edited ? minuteSteps(ctx.stepMinutes, r.start, r.end, offset) : null;
    const scale = before && counted !== null ? counted / before : 1;
    distanceKm = (r.summary.distanceM / 1000) * scale;
    distanceFrom = "tracker";
  } else if (steps && ctx.stride[kind]) {
    distanceKm = (steps * ctx.stride[kind]!) / 1000;
    distanceFrom = "steps";
  }

  const restingHr = ctx.restingOn.get(localDate(start, offset)) ?? ctx.typicalResting ?? ASSUMED_RESTING_HR;
  const hr = hrStats(ctx.heartRate, start, end, ctx.hrMax, restingHr);
  const pace = distanceKm !== null && distanceKm >= 0.2 ? Math.round(((moving ?? minutes) * 60) / distanceKm) : null;

  const splits = (r?.splits ?? []).filter((s) => s.start >= start - 30_000 && s.end <= end + 30_000);
  const splitViews = splits.map((s, i): WalkSplit => {
    const unit = s.distanceM !== null && Math.abs(s.distanceM - 1609) < 150 ? "Mile" : "Km";
    const inSplit = slice(ctx.heartRate, s.start, s.end);
    return {
      label: `${unit} ${i + 1}`,
      sec: Math.round((s.activeMs ?? s.end - s.start) / 1000),
      distanceM: s.distanceM === null ? null : Math.round(s.distanceM),
      hr: inSplit.length >= 10 ? Math.round(inSplit.reduce((a, x) => a + x.bpm, 0) / inSplit.length) : null,
    };
  });

  let chart: WalkView["chart"] = null;
  if (hr) {
    const from = start - MIN;
    const to = end + MIN;
    const stepSec = Math.max(5, Math.ceil((to - from) / 1000 / 400 / 5) * 5);
    const sec = (t: number) => Math.round((t - start) / 1000);
    chart = {
      start,
      end,
      hr: downsample(ctx.heartRate, from, to, stepSec).map(([t, v]) => [sec(t), Math.round(v)] as [number, number]),
      segments: splits.map((s) => [sec(s.start), sec(s.end)] as [number, number]),
      names: splitViews.map((s) => s.label),
      rests: pauses(r?.events ?? [], start, end).map(([a, b]) => [sec(a), sec(b)] as [number, number]),
    };
  }

  const tag: WalkView["tag"] = e?.tag ?? (kind === "run" || origin !== "auto" ? "workout" : "review");
  const overlap = (m: { startedAt: number; endedAt: number | null }) => (m.endedAt ? Math.min(end, m.endedAt) - Math.max(start, m.startedAt) : 0);
  return {
    id: r?.id ?? e!.id,
    kind,
    origin,
    tag,
    suggestion: tag === "review" ? suggest(minutes, moving, distanceKm, steps) : null,
    label: tag === "everyday" ? (e?.label ?? null) : null,
    name: r?.name ?? (kind === "run" ? "Run" : "Walk"),
    startedAt: start,
    endedAt: end,
    utcOffsetMinutes: offset,
    minutes: round1(minutes),
    activeMinutes: moving === null ? null : round1(moving),
    distanceKm: distanceKm === null ? null : Math.round(distanceKm * 100) / 100,
    distanceFrom,
    steps: steps === null ? null : Math.round(steps),
    paceSecPerKm: pace,
    cadenceSpm: r?.summary.cadenceSpm ?? (steps && (moving ?? minutes) > 0 ? Math.round(steps / (moving ?? minutes)) : null),
    elevationM: r?.summary.elevationM === undefined ? null : Math.round(r.summary.elevationM),
    vo2max: r?.summary.vo2max ?? null,
    calories: !edited && r?.summary.calories ? Math.round(r.summary.calories) : null,
    hasGps: Boolean(r?.hasGps),
    hr,
    restingHr,
    beatsPerKm: hr?.extraBeats != null && distanceKm !== null && distanceKm >= 0.5 ? Math.round(hr.extraBeats / distanceKm) : null,
    splits: splitViews,
    chart,
    edited,
    recorded: r ? [r.start, r.end] : null,
    partOf: ctx.matches.find((m) => overlap(m) >= 0.5 * (end - start))?.id ?? null,
  };
}

/** Started in the Google Health app (it tracked GPS, or says it was recorded actively), not spotted by the tracker. */
function startedInApp(r: Recording): boolean {
  return r.hasGps === true || r.recordingMethod === "ACTIVELY_MEASURED" || r.recordingMethod === "MANUAL";
}

/**
 * What a walk the tracker spotted looks like. Shopping and errands are slow, with lots of stops;
 * a walk for its own sake is steady and brisk (5+ km/h, 100+ steps a minute).
 */
export function suggest(minutes: number, moving: number | null, km: number | null, steps: number | null): "workout" | "everyday" | null {
  const speed = km !== null && minutes > 0 ? km / (minutes / 60) : null;
  const cadence = steps !== null && minutes > 0 ? steps / minutes : null;
  const stops = moving !== null && minutes > 0 ? 1 - moving / minutes : null;
  if ((speed !== null && speed < 4.3) || (cadence !== null && cadence < 85) || (stops !== null && stops > 0.25)) return "everyday";
  const brisk =
    minutes >= 10 &&
    (speed !== null || cadence !== null) &&
    (speed === null || speed >= 5) &&
    (cadence === null || cadence >= 100) &&
    (stops === null || stops < 0.15);
  return brisk ? "workout" : null;
}

/** Steps between two times, from the minute counts; null when there's no minute data for those days. */
function minuteSteps(byDate: Record<string, [number, number][]>, start: number, end: number, offset: number): number | null {
  const dates = [...new Set([localDate(start, offset), localDate(end, offset)])].filter((d) => byDate[d]);
  if (dates.length === 0) return null;
  let n = 0;
  for (const d of dates) for (const [t, c] of byDate[d]) if (t >= start && t < end) n += c;
  return n;
}

/** Pauses (yours or automatic) as [from, to], within the walk. */
function pauses(events: Recording["events"], start: number, end: number): [number, number][] {
  const out: [number, number][] = [];
  let open: number | null = null;
  for (const e of [...events].sort((a, b) => a.t - b.t)) {
    if (e.type === "PAUSE" || e.type === "AUTO_PAUSE") open ??= e.t;
    else if ((e.type === "RESUME" || e.type === "AUTO_RESUME") && open !== null) {
      if (e.t > open) out.push([Math.max(start, open), Math.min(end, e.t)]);
      open = null;
    }
  }
  return out.filter(([a, b]) => b > a);
}

function strideOf(walks: Recording[], kind: WalkKind): number | null {
  const strides = walks
    .filter((r) => walkKind(r.type) === kind && r.summary.distanceM && r.summary.steps)
    .map((r) => r.summary.distanceM! / r.summary.steps!);
  return strides.length > 0 ? percentile(strides, 0.5) : null;
}

const localDate = (t: number, offsetMin: number) => new Date(t + offsetMin * MIN).toISOString().slice(0, 10);
const round1 = (v: number) => Math.round(v * 10) / 10;
