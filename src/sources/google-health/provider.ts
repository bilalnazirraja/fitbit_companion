// Wearable provider backed by the Google Health API: Fitbit (and Pixel Watch) data.
// Data types: https://developers.google.com/health/data-types
import type {
  DailyContext,
  HrSample,
  Recording,
  StepMinute,
  Stretch,
  TimeRange,
  WearableProvider,
} from "../../model.ts";
import { mergeDaily, mergeSamples } from "../../sync/merge.ts";
import type { DataPoint, GoogleHealthClient } from "./client.ts";

const DAY = 86_400_000;
export const PROVIDER_ID = "google-health";
/** Data from Google's own trackers and watches only (Fitbit, Pixel Watch), not phones or other apps. */
const WEARABLES = "users/me/dataSourceFamilies/google-wearables";

/** RFC 3339 UTC with seconds, as the filter grammar expects. */
export const isoTime = (t: number) => new Date(t).toISOString().replace(/\.\d{3}Z$/, "Z");
export const isoDate = (t: number) => new Date(t).toISOString().slice(0, 10);

/** Protobuf JSON duration ("3600s", "-18000s", "1.5s") to milliseconds. */
export function parseDuration(value: unknown): number {
  if (typeof value !== "string") return NaN;
  const m = /^(-?\d+(?:\.\d+)?)s$/.exec(value.trim());
  return m ? Math.round(Number(m[1]) * 1000) : NaN;
}

function num(value: unknown): number | undefined {
  const n = typeof value === "string" || typeof value === "number" ? Number(value) : NaN;
  return Number.isFinite(n) ? n : undefined;
}

type Obj = Record<string, any>;

export function parseHeartRate(dp: DataPoint): HrSample | null {
  const hr = dp.heartRate as Obj | undefined;
  const t = Date.parse(hr?.sampleTime?.physicalTime ?? "");
  const bpm = num(hr?.beatsPerMinute);
  return Number.isFinite(t) && bpm !== undefined && bpm > 0 ? { t, bpm } : null;
}

/** Millimetres (as the API reports lengths) to metres. */
const metres = (value: unknown) => {
  const mm = num(value);
  return mm === undefined ? undefined : mm / 1000;
};

export function parseExercise(dp: DataPoint): Recording | null {
  const ex = dp.exercise as Obj | undefined;
  const start = Date.parse(ex?.interval?.startTime ?? "");
  const end = Date.parse(ex?.interval?.endTime ?? "");
  if (!ex || !Number.isFinite(start) || !Number.isFinite(end)) return null;
  const m: Obj = ex.metricsSummary ?? {};
  const zones: Obj | undefined = m.heartRateZoneDurations;
  const offset = parseDuration(ex.interval.startUtcOffset);
  // Splits default to every km (or mile); lap summaries split by distance are the fallback.
  const rawSplits = ((ex.splits?.length ? ex.splits : (ex.splitSummaries ?? []).filter((s: Obj) => s.splitType === "DISTANCE")) ?? []) as Obj[];
  const splits = rawSplits
    .map((s) => ({
      start: Date.parse(s.startTime ?? ""),
      end: Date.parse(s.endTime ?? ""),
      distanceM: metres(s.metricsSummary?.distanceMillimeters) ?? null,
      activeMs: s.activeDuration ? parseDuration(s.activeDuration) || null : null,
    }))
    .filter((s) => Number.isFinite(s.start) && Number.isFinite(s.end) && s.end > s.start)
    .sort((a, b) => a.start - b.start);
  const method = (dp.dataSource as Obj | undefined)?.recordingMethod;
  return {
    id: String(dp.name ?? start).split("/").pop()!,
    provider: PROVIDER_ID,
    type: String(ex.exerciseType ?? "EXERCISE_TYPE_UNSPECIFIED"),
    name: String(ex.displayName ?? ex.exerciseType ?? "Exercise"),
    start,
    end,
    utcOffsetMinutes: Number.isFinite(offset) ? offset / 60_000 : 0,
    events: ((ex.exerciseEvents ?? []) as Obj[])
      .map((e) => ({ t: Date.parse(e.eventTime ?? ""), type: String(e.exerciseEventType ?? "") }))
      .filter((e) => Number.isFinite(e.t)),
    summary: {
      avgHr: num(m.averageHeartRateBeatsPerMinute),
      calories: num(m.caloriesKcal),
      activeMs: ex.activeDuration ? parseDuration(ex.activeDuration) : undefined,
      zonesMs: zones
        ? {
            light: parseDuration(zones.lightTime) || 0,
            moderate: parseDuration(zones.moderateTime) || 0,
            vigorous: parseDuration(zones.vigorousTime) || 0,
            peak: parseDuration(zones.peakTime) || 0,
          }
        : undefined,
      distanceM: metres(m.distanceMillimeters),
      steps: num(m.steps),
      elevationM: metres(m.elevationGainMillimeters),
      cadenceSpm: num(m.mobilityMetrics?.avgCadenceStepsPerMinute),
      vo2max: num(m.runVo2Max),
    },
    ...(splits.length > 0 ? { splits } : {}),
    ...(ex.exerciseMetadata?.hasGps === true ? { hasGps: true } : {}),
    ...(typeof method === "string" && method ? { recordingMethod: method } : {}),
  };
}

const WORN = new Set(["FITNESS_BAND", "WATCH", "RING"]);

/** Who recorded a data point: a name for its source, and whether it's worn (tracker, watch) rather than a phone. */
export function sourceOf(dp: DataPoint): { source: string; wearable: boolean } {
  const ds = (dp.dataSource ?? {}) as Obj;
  const device = (ds.device ?? {}) as Obj;
  const form = typeof device.formFactor === "string" ? device.formFactor : "";
  const plain = (v: unknown) => (typeof v === "string" && v ? v.toLowerCase().replace(/_/g, " ") : "");
  const source =
    (typeof device.displayName === "string" && device.displayName) ||
    [device.manufacturer, plain(form)].filter((v) => typeof v === "string" && v).join(" ") ||
    (typeof ds.application?.packageName === "string" && ds.application.packageName) ||
    plain(ds.platform);
  return { source, wearable: WORN.has(form) || (ds.platform === "FITBIT" && form !== "PHONE") };
}

/** Steps in one interval (a minute, at the API's resolution), with who counted them. */
export function parseSteps(dp: DataPoint): StepMinute | null {
  const s = dp.steps as Obj | undefined;
  const t = Date.parse(s?.interval?.startTime ?? "");
  const count = num(s?.count);
  if (!s || !Number.isFinite(t) || count === undefined) return null;
  const offset = parseDuration(s.interval.startUtcOffset);
  const date = civilDate(s.interval.civilStartTime?.date) ?? isoDate(t + (Number.isFinite(offset) ? offset : 0));
  return { t, count, date, ...sourceOf(dp) };
}

function parseStretch(interval: Obj | undefined): Stretch | null {
  const start = Date.parse(interval?.startTime ?? "");
  const end = Date.parse(interval?.endTime ?? "");
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null;
  const offset = parseDuration(interval!.startUtcOffset);
  return { start, end, utcOffsetMinutes: Number.isFinite(offset) ? offset / 60_000 : 0 };
}

/** A stretch of sitting still, as the tracker marked it. */
export const parseSedentary = (dp: DataPoint) => parseStretch((dp.sedentaryPeriod as Obj | undefined)?.interval);
/** Any sleep, main or nap, as a stretch of time. */
export const parseSleepStretch = (dp: DataPoint) => parseStretch((dp.sleep as Obj | undefined)?.interval);

function civilDate(d: Obj | undefined): string | null {
  if (!d?.year || !d?.month || !d?.day) return null;
  return `${d.year}-${String(d.month).padStart(2, "0")}-${String(d.day).padStart(2, "0")}`;
}

export function parseRestingHr(dp: DataPoint): DailyContext | null {
  const r = dp.dailyRestingHeartRate as Obj | undefined;
  const date = civilDate(r?.date);
  const bpm = num(r?.beatsPerMinute);
  return date && bpm ? { date, restingHr: bpm } : null;
}

export function parseDailyHrv(dp: DataPoint): DailyContext | null {
  const h = dp.dailyHeartRateVariability as Obj | undefined;
  const date = civilDate(h?.date);
  const ms = num(h?.averageHeartRateVariabilityMilliseconds);
  return date && ms ? { date, hrvMs: ms } : null;
}

/** Main sleep, keyed by the local date you woke up (the night before that day's matches). */
export function parseSleep(dp: DataPoint): DailyContext | null {
  const s = dp.sleep as Obj | undefined;
  const end = Date.parse(s?.interval?.endTime ?? "");
  if (!s || !Number.isFinite(end) || s.metadata?.mainSleep === false) return null;
  const offset = parseDuration(s.interval.endUtcOffset);
  const date = isoDate(end + (Number.isFinite(offset) ? offset : 0));
  return {
    date,
    sleepMinutes: num(s.summary?.minutesAsleep),
    sleepAwakeMinutes: num(s.summary?.minutesAwake),
  };
}

function nonNull<T>(v: T | null): v is T {
  return v !== null;
}

export function googleHealthProvider(client: GoogleHealthClient, log: (msg: string) => void = () => {}): WearableProvider {
  /** Daily data is optional context, so a missing permission shouldn't stop the sync. */
  async function optional<T>(label: string, run: () => Promise<T[]>): Promise<T[]> {
    try {
      return await run();
    } catch (err) {
      log(`Skipping ${label}: ${(err as Error).message.split("\n")[0]}`);
      return [];
    }
  }

  return {
    id: PROVIDER_ID,

    async recordings(range: TimeRange) {
      // Exercise sessions are filtered on local (civil) dates; pad a day each side, then trim by real time.
      const filter =
        `exercise.interval.civil_start_time >= "${isoDate(range.from - DAY)}" AND ` +
        `exercise.interval.civil_start_time < "${isoDate(range.to + DAY)}"`;
      const points = await client.listAll("exercise", filter, 25);
      return points
        .map(parseExercise)
        .filter(nonNull)
        .filter((r) => r.end > range.from && r.start < range.to)
        .sort((a, b) => a.start - b.start);
    },

    async heartRate(range: TimeRange) {
      const filter =
        `heart_rate.sample_time.physical_time >= "${isoTime(range.from)}" AND ` +
        `heart_rate.sample_time.physical_time < "${isoTime(range.to)}"`;
      const points = await client.listAll("heart-rate", filter, 10_000);
      return mergeSamples(points.map(parseHeartRate).filter(nonNull));
    },

    async daily(fromDate: string, toDate: string) {
      const until = isoDate(Date.parse(toDate) + DAY);
      const range = (field: string) => `${field} >= "${fromDate}" AND ${field} < "${until}"`;
      const resting = await optional("resting heart rate", async () =>
        (await client.listAll("daily-resting-heart-rate", range("daily_resting_heart_rate.date"), 10_000))
          .map(parseRestingHr)
          .filter(nonNull),
      );
      const hrv = await optional("heart rate variability", async () =>
        (await client.listAll("daily-heart-rate-variability", range("daily_heart_rate_variability.date"), 10_000))
          .map(parseDailyHrv)
          .filter(nonNull),
      );
      const sleep = await optional("sleep", async () =>
        (await client.listAll("sleep", range("sleep.interval.civil_end_time"), 25)).map(parseSleep).filter(nonNull),
      );
      return mergeDaily(resting, hrv, sleep);
    },

    async activity(fromDate: string, toDate: string) {
      const civil = (field: string, until: string) => `${field} >= "${fromDate}" AND ${field} < "${until}"`;
      const dayAfter = isoDate(Date.parse(toDate) + DAY);
      const stepsFilter = civil("steps.interval.civil_start_time", dayAfter);
      // Your tracker's steps alone: with every source, a phone counting the same walk doubles them.
      let steps: StepMinute[] = [];
      try {
        steps = (await client.listAll("steps", stepsFilter, 10_000, { dataSourceFamily: WEARABLES })).map(parseSteps).filter(nonNull);
      } catch (err) {
        log(`Steps from wearables alone weren't available: ${(err as Error).message.split("\n")[0]}`);
      }
      // Otherwise every source, and one is picked per day (see summariseDays).
      if (steps.length === 0) {
        steps = await optional("steps", async () => (await client.listAll("steps", stepsFilter, 10_000)).map(parseSteps).filter(nonNull));
      }
      const sitting = await optional("sitting time", async () =>
        (await client.listAll("sedentary-period", civil("sedentary_period.interval.civil_start_time", dayAfter), 10_000))
          .map(parseSedentary)
          .filter(nonNull),
      );
      // Sleep is taken out of the sitting time; tonight's ends tomorrow, so look a day further.
      const sleep = await optional("sleep times", async () =>
        (await client.listAll("sleep", civil("sleep.interval.civil_end_time", isoDate(Date.parse(toDate) + 2 * DAY)), 25))
          .map(parseSleepStretch)
          .filter(nonNull),
      );
      return { steps, sitting, sleep };
    },
  };
}
