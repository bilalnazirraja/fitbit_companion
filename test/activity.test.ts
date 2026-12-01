import assert from "node:assert/strict";
import { test } from "node:test";
import { buildActivity, suggest } from "../src/analysis/activity.ts";
import { activityLines } from "../src/ai/prompts.ts";
import { InputError } from "../src/journal/entries.ts";
import { isUnchanged, parseWalk } from "../src/journal/walks.ts";
import { googleHealthProvider, parseExercise, parseSedentary, parseSteps } from "../src/sources/google-health/provider.ts";
import { summariseDays, walkKind } from "../src/sync/activity-sync.ts";

const MIN = 60_000;
const H = 3_600_000;
const OFFSET_MIN = 300; // UTC+5

test("parses steps, sitting stretches, and a walk's distance, steps, splits and GPS", () => {
  assert.deepEqual(
    parseSteps({ steps: { interval: { startTime: "2026-11-30T19:30:00Z", endTime: "2026-11-30T19:31:00Z", startUtcOffset: "18000s" }, count: "42" } }),
    { t: Date.parse("2026-11-30T19:30:00Z"), count: 42, date: "2026-12-01" },
    "the local date: 00:30 on the 1st in UTC+5",
  );
  assert.deepEqual(parseSedentary({ sedentaryPeriod: { interval: { startTime: "2026-12-01T04:00:00Z", endTime: "2026-12-01T05:10:00Z", startUtcOffset: "18000s" } } }), {
    start: Date.parse("2026-12-01T04:00:00Z"),
    end: Date.parse("2026-12-01T05:10:00Z"),
    utcOffsetMinutes: 300,
  });
  const walk = parseExercise({
    name: "users/me/dataTypes/exercise/dataPoints/w1",
    dataSource: { recordingMethod: "ACTIVELY_MEASURED" },
    exercise: {
      interval: { startTime: "2026-11-30T12:00:00Z", endTime: "2026-11-30T12:30:00Z", startUtcOffset: "18000s" },
      exerciseType: "WALKING",
      displayName: "Walk",
      activeDuration: "1700s",
      metricsSummary: { distanceMillimeters: "2400000", steps: "3200", elevationGainMillimeters: "12000", mobilityMetrics: { avgCadenceStepsPerMinute: 112 } },
      exerciseMetadata: { hasGps: true },
      splits: [
        { startTime: "2026-11-30T12:00:00Z", endTime: "2026-11-30T12:12:30Z", metricsSummary: { distanceMillimeters: "1000000" } },
        { startTime: "2026-11-30T12:12:30Z", endTime: "2026-11-30T12:25:00Z", metricsSummary: { distanceMillimeters: "1000000" } },
      ],
    },
  })!;
  assert.equal(walk.summary.distanceM, 2400);
  assert.equal(walk.summary.steps, 3200);
  assert.equal(walk.summary.elevationM, 12);
  assert.equal(walk.summary.cadenceSpm, 112);
  assert.equal(walk.splits!.length, 2);
  assert.equal(walk.splits![0].distanceM, 1000);
  assert.equal(walk.hasGps, true);
  assert.equal(walk.recordingMethod, "ACTIVELY_MEASURED");
  assert.equal(walkKind(walk.type), "walk");
  assert.equal(walkKind("EXERCISE_TYPE_TRAIL_RUN"), "run");
  assert.equal(walkKind("SQUASH"), null);
});

test("asks for steps, sitting and sleep by local date", async () => {
  const seen: { type: string; filter: string }[] = [];
  const provider = googleHealthProvider({
    listAll: async (type, filter) => {
      seen.push({ type, filter });
      return [];
    },
  });
  await provider.activity!("2026-11-30", "2026-12-01");
  assert.deepEqual(
    seen.map((s) => s.type),
    ["steps", "sedentary-period", "sleep"],
  );
  assert.equal(seen[0].filter, 'steps.interval.civil_start_time >= "2026-11-30" AND steps.interval.civil_start_time < "2026-12-02"');
  assert.equal(seen[1].filter, 'sedentary_period.interval.civil_start_time >= "2026-11-30" AND sedentary_period.interval.civil_start_time < "2026-12-02"');
  assert.equal(seen[2].filter, 'sleep.interval.civil_end_time >= "2026-11-30" AND sleep.interval.civil_end_time < "2026-12-03"', "tonight's sleep ends tomorrow");
});

test("sitting has sleep cut out and is split at local midnight; a minute counted twice counts once", () => {
  // Local midnight of 1 Dec in UTC+5.
  const d1 = Date.parse("2026-12-01T00:00:00Z") - OFFSET_MIN * MIN;
  const stretch = (start: number, end: number) => ({ start, end, utcOffsetMinutes: OFFSET_MIN });
  const out = summariseDays(
    {
      steps: [
        { t: d1 + 8 * H, count: 30, date: "2026-12-01" },
        { t: d1 + 8 * H, count: 40, date: "2026-12-01" },
        { t: d1 + 8 * H + MIN, count: 0, date: "2026-12-01" },
      ],
      // 22:00 to 08:00 overnight, asleep 23:30 to 07:00; then 13:00 to 13:45.
      sitting: [stretch(d1 - 2 * H, d1 + 8 * H), stretch(d1 + 13 * H, d1 + 13 * H + 45 * MIN)],
      sleep: [stretch(d1 - 0.5 * H, d1 + 7 * H)],
    },
    "2026-11-30",
    "2026-12-01",
  );
  assert.deepEqual(out.days, [
    { date: "2026-11-30", steps: null, sits: [[1320, 1410]] },
    { date: "2026-12-01", steps: 40, sits: [[420, 480], [780, 825]] },
  ]);
  assert.deepEqual(out.stepMinutes, { "2026-12-01": [[d1 + 8 * H, 40]] }, "only minutes with steps are kept");
});

test("a walk the tracker spotted is suggested from its pace, steps and stops", () => {
  assert.equal(suggest(40, 38, 3.6, 4400), "workout", "5.4 km/h, 110 steps a minute, hardly a stop");
  assert.equal(suggest(55, 30, 2.8, 3500), "everyday", "slow, with long stops: the shops");
  assert.equal(suggest(30, null, 2.2, null), null, "4.4 km/h: hard to say");
});

test("walks you add need times; your changes to the tracker's walks only touch what you send", () => {
  const now = Date.parse("2026-12-01T12:00:00Z");
  assert.throws(() => parseWalk({ kind: "walk" }, now, undefined, null), InputError);
  const added = parseWalk({ kind: "run", startedAt: now - 40 * MIN, endedAt: now - 10 * MIN, tag: "workout" }, now, undefined, null);
  assert.equal(added.source, "manual");
  assert.match(added.id, /^w_/);
  assert.throws(() => parseWalk({ distanceKm: 0 }, now, added, null), /Distance/);

  const tracked = { id: "abc" };
  const tagged = parseWalk({ tag: "everyday", label: "  Dolmen   Mall " }, now, undefined, tracked);
  assert.equal(tagged.source, "tracker");
  assert.equal(tagged.label, "Dolmen Mall");
  assert.equal(tagged.startedAt, null, "times untouched");
  const workout = parseWalk({ tag: "workout" }, now, tagged, tracked);
  assert.equal(workout.label, null, "a place only goes with everyday walking");
  const retimed = parseWalk({ startedAt: now - 30 * MIN, endedAt: now }, now, workout, tracked);
  const reset = parseWalk({ startedAt: null, endedAt: null, tag: null }, now, retimed, tracked);
  assert.equal(reset.startedAt, null);
  assert.ok(isUnchanged(reset), "nothing left to keep");
});

test("the AI gets a line on sitting and one on steps and workouts", () => {
  const now = Date.parse("2026-12-10T12:00:00Z");
  const days = Array.from({ length: 10 }, (_, i) => ({
    date: `2026-12-${String(i + 1).padStart(2, "0")}`,
    steps: 7000 + i * 100,
    sits: [
      [540, 620],
      [700, 730],
    ] as [number, number][],
  }));
  const view = buildActivity({
    activity: { since: "2026-12-01", syncedAt: now, days, walks: [] },
    entries: {
      w_1: { id: "w_1", source: "manual", kind: "walk", tag: "workout", label: null, startedAt: now - 2 * 86_400_000, endedAt: now - 2 * 86_400_000 + 40 * MIN, distanceKm: 3.2, utcOffsetMinutes: 300, createdAt: now, updatedAt: now },
    },
    stepMinutes: {},
    heartRate: [],
    daily: [],
    hrMax: null,
    sitGoalMin: 60,
    matches: [],
  })!;
  const lines = activityLines(view, now);
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^sitting per day, last 7 days: avg 1h50, longest stretch 1h20, 7 sits over their 60min goal$/);
  assert.match(lines[1], /steps avg 7\d{3}\/day, workouts 1 walk 3\.2km/);
});
