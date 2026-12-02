import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { mulberry32 } from "../src/analysis/stats.ts";
import { simulateSession, simulateWearable } from "../src/demo/simulate.ts";
import type { WearableData } from "../src/model.ts";
import { createApp } from "../src/server/app.ts";
import { memoryKv } from "../src/server/kv.ts";
import { SCOPES } from "../src/sources/google-health/oauth.ts";
import { leagueSessions, syntheticMatch } from "./fixtures.ts";

const SCORES = readFileSync(resolve(import.meta.dirname, "..", "scores.txt"), "utf8");
const BASE = "https://journal.test";
const iso = (t: number) => new Date(t).toISOString();

/** Everyday activity the fake Google Health API serves (a tracker on UTC+5). */
interface FakeActivity {
  /** `phone`: counted by the phone too (Google Health keeps every source). */
  steps: { t: number; count: number; phone?: boolean }[];
  sitting: { start: number; end: number }[];
  sleep: { start: number; end: number }[];
  walks: { id: string; type: string; start: number; end: number; distanceM: number; steps: number; hasGps?: boolean }[];
}
const TRACKER_OFFSET = 5 * 3_600_000;

/** Scores app, Google's token endpoint, the Google Health API and OpenAI, answering from simulated data. */
function fakeInternet(wearable: WearableData, activity?: FakeActivity) {
  const calls: string[] = [];
  const openai: Record<string, any>[] = [];
  const doFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    calls.push(`${url.hostname}${url.pathname}`);
    if (url.hostname === "scores.test") return Response.json(JSON.parse(SCORES));
    if (url.href === "https://oauth2.googleapis.com/token") {
      const form = new URLSearchParams(String(init?.body));
      const code = form.get("code") ?? "";
      if (code.startsWith("signin:")) {
        // "Sign in with Google": an ID token for the email in the code (signin:<email>[:<audience>]).
        const [, email, aud = "client-id"] = code.split(":");
        const claims = { iss: "https://accounts.google.com", aud, sub: `sub-${email}`, email, email_verified: true, name: email.split("@")[0], exp: 4_102_444_800 };
        const part = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
        return Response.json({ id_token: `${part({ alg: "RS256" })}.${part(claims)}.sig`, access_token: "id-at", expires_in: 3600 });
      }
      if (form.get("grant_type") === "authorization_code" && form.get("code") !== "good-code") {
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      return Response.json({ access_token: "at", refresh_token: "rt", expires_in: 3600, scope: SCOPES.join(" ") });
    }
    if (url.hostname === "api.openai.com") {
      openai.push(JSON.parse(String(init?.body)));
      return Response.json({
        status: "completed",
        output: [{ type: "reasoning" }, { type: "message", content: [{ type: "output_text", text: "- Solid match.\nTry: hold the T." }] }],
        usage: { input_tokens: 600, input_tokens_details: { cached_tokens: 0 }, output_tokens: 400, output_tokens_details: { reasoning_tokens: 200 } },
      });
    }
    if (url.hostname === "health.googleapis.com") {
      const type = url.pathname.split("/dataTypes/")[1].split("/")[0];
      const [from, to] = [...(url.searchParams.get("filter") ?? "").matchAll(/"([^"]+)"/g)].map((m) => Date.parse(m[1]));
      // Civil (local) dates in the filter: compare in the tracker's local time.
      const local = (t: number) => t + TRACKER_OFFSET;
      const interval = (start: number, end: number) => ({ startTime: iso(start), endTime: iso(end), startUtcOffset: "18000s", endUtcOffset: "18000s" });
      if (type === "exercise") {
        return Response.json({
          dataPoints: [
            ...wearable.recordings
              .filter((r) => r.start >= from && r.start < to)
              .map((r) => ({
                name: `users/me/dataTypes/exercise/dataPoints/${r.id}`,
                exercise: { interval: { startTime: iso(r.start), endTime: iso(r.end), startUtcOffset: "18000s" }, exerciseType: "SQUASH" },
              })),
            ...(activity?.walks ?? [])
              .filter((w) => local(w.start) >= from && local(w.start) < to)
              .map((w) => ({
                name: `users/me/dataTypes/exercise/dataPoints/${w.id}`,
                dataSource: { recordingMethod: w.hasGps ? "ACTIVELY_MEASURED" : "PASSIVELY_MEASURED" },
                exercise: {
                  interval: interval(w.start, w.end),
                  exerciseType: w.type,
                  displayName: w.type === "RUNNING" ? "Run" : "Walk",
                  metricsSummary: { distanceMillimeters: String(w.distanceM * 1000), steps: String(w.steps) },
                  exerciseMetadata: { hasGps: Boolean(w.hasGps) },
                  splits: [{ startTime: iso(w.start), endTime: iso(w.start + (w.end - w.start) / 2), metricsSummary: { distanceMillimeters: "1000000" } }],
                },
              })),
          ],
        });
      }
      if (type === "steps") {
        const wearablesOnly = (url.searchParams.get("dataSourceFamily") ?? "").endsWith("/google-wearables");
        return Response.json({
          dataPoints: (activity?.steps ?? [])
            .filter((s) => local(s.t) >= from && local(s.t) < to && !(wearablesOnly && s.phone))
            .map((s) => ({
              dataSource: s.phone
                ? { platform: "HEALTH_CONNECT", device: { formFactor: "PHONE", displayName: "Pixel 8" } }
                : { platform: "FITBIT", device: { formFactor: "FITNESS_BAND", displayName: "Fitbit Air" } },
              steps: { interval: interval(s.t, s.t + 60_000), count: String(s.count) },
            })),
        });
      }
      if (type === "sedentary-period") {
        return Response.json({
          dataPoints: (activity?.sitting ?? []).filter((s) => local(s.start) >= from && local(s.start) < to).map((s) => ({ sedentaryPeriod: { interval: interval(s.start, s.end) } })),
        });
      }
      if (type === "sleep" && activity) {
        return Response.json({
          dataPoints: activity.sleep.filter((s) => local(s.end) >= from && local(s.end) < to).map((s) => ({ sleep: { interval: interval(s.start, s.end), summary: {} } })),
        });
      }
      if (type === "heart-rate") {
        return Response.json({
          dataPoints: wearable.heartRate
            .filter((s) => s.t >= from && s.t < to)
            .map((s) => ({ heartRate: { sampleTime: { physicalTime: iso(s.t) }, beatsPerMinute: String(s.bpm) } })),
        });
      }
      return Response.json({ dataPoints: [] });
    }
    throw new Error(`Unexpected request to ${url.href}`);
  }) as typeof fetch;
  return { doFetch, calls, openai };
}

/** A tiny browser: keeps cookies, never follows redirects. */
function browser(handle: (req: Request) => Promise<Response>) {
  const jar = new Map<string, string>();
  return async (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    if (jar.size > 0) headers.set("cookie", [...jar].map(([k, v]) => `${k}=${v}`).join("; "));
    const res = await handle(new Request(`${BASE}${path}`, { ...init, headers }));
    for (const c of res.headers.getSetCookie()) {
      const [name, value] = c.split(";")[0].split("=");
      if (/Max-Age=0/.test(c)) jar.delete(name);
      else jar.set(name, value);
    }
    return res;
  };
}

const form = (fields: Record<string, string>): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded", origin: BASE },
  body: new URLSearchParams(fields).toString(),
});
const send = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { "content-type": "application/json", origin: BASE },
  body: JSON.stringify(body),
});
const post = { method: "POST", headers: { origin: BASE } };

function setup(env: Record<string, string> = {}, extra: { syncBudgetMs?: number; wearable?: WearableData; activity?: FakeActivity } = {}) {
  const wearable = extra.wearable ?? simulateWearable(leagueSessions(), "Usama", { seed: 3 }).wearable;
  const net = fakeInternet(wearable, extra.activity);
  const kv = memoryKv();
  const app = createApp({
    kv,
    env: {
      SESSION_SECRET: "test-secret",
      OWNER_EMAIL: OWNER,
      GOOGLE_CLIENT_ID: "client-id",
      GOOGLE_CLIENT_SECRET: "client-secret",
      SCORES_URL: "https://scores.test/api/state",
      ...env,
    },
    fetch: net.doFetch,
    syncBudgetMs: extra.syncBudgetMs,
  });
  return { app, kv, net, open: browser(app) };
}

const OWNER = "bilal@example.com";

/** Signs in through the "Sign in with Google" flow; returns where the app sent us afterwards. */
async function signIn(open: ReturnType<typeof browser>, email: string): Promise<string> {
  const start = new URL((await open("/auth/google")).headers.get("location")!);
  const back = await open(`/oauth/callback?state=${start.searchParams.get("state")}&code=signin:${email}`);
  return back.headers.get("location") ?? "";
}

async function connect(open: ReturnType<typeof browser>) {
  const start = new URL((await open("/connect")).headers.get("location")!);
  await open(`/oauth/callback?state=${start.searchParams.get("state")}&code=good-code`);
}

type Reply = { ok: boolean; message: string; pending: number; id: string; state: any; notes: any; insight: any; cached: boolean; usage: any };
const reply = async (res: Response) => (await res.json()) as Reply;

const embedded = (html: string) =>
  JSON.parse(html.match(/<script id="data" type="application\/json">([\s\S]*?)<\/script>/)![1]);

test("visitors see the owner's journal as a demo; everything else needs Google sign-in", async () => {
  const { open } = setup();
  const home = await open("/");
  assert.equal(home.status, 200, "the demo is public");
  const visitor = embedded(await home.text());
  assert.equal(visitor.canEdit, false);
  assert.equal(visitor.demo, true);
  assert.equal((await open("/api/data")).status, 200);
  assert.equal((await open("/sync", { method: "POST" })).status, 401);
  assert.equal((await open("/api/matches", send("POST", { sport: "squash" }))).status, 401);
  assert.equal((await open("/api/ai", send("POST", { scope: "overview" }))).status, 401, "visitors can't spend on AI");
  assert.equal((await open("/api/workouts?from=0&to=1")).status, 401);
  assert.equal((await open("/connect")).status, 303);
  assert.match(await (await open("/login")).text(), /Sign in with Google/);

  const google = new URL((await open("/auth/google")).headers.get("location")!);
  assert.equal(google.origin, "https://accounts.google.com");
  assert.equal(google.searchParams.get("scope"), "openid email profile", "signing in asks only who you are, never for health data");

  assert.equal(await signIn(open, OWNER), "/", "the owner goes straight to their journal");
  const page = await (await open("/")).text();
  assert.match(page, /Powered by/);
  const state = embedded(page);
  assert.equal(state.canEdit, true);
  assert.equal(state.demo, false);
  assert.equal(state.account.email, OWNER);
  assert.equal(state.league.players.length, 6, "the owner's league history is imported once");
});

test("the owner's email matches however it's written", async () => {
  const { open } = setup({ OWNER_EMAIL: ' "Bilal.Raja+journal@GoogleMail.com" ' });
  assert.equal(await signIn(open, "bilalraja@gmail.com"), "/", "no welcome: it's the owner");
  const state = (await (await open("/api/data")).json()) as { canEdit: boolean; league: { players: string[] } | null };
  assert.equal(state.canEdit, true);
  assert.equal(state.league?.players.length, 6, "signing in opens the owner's journal, not a new one");
});

test("Back and Forward can't show the sign-in page signed in, or your journal signed out", async () => {
  const { open } = setup();
  const start = new URL((await open("/auth/google")).headers.get("location")!);
  const callback = `/oauth/callback?state=${start.searchParams.get("state")}&code=signin:${OWNER}`;
  await open(callback);
  assert.equal((await open("/login")).headers.get("location"), "/", "the sign-in page sends you on to your journal");
  assert.equal((await open("/auth/google")).headers.get("location"), "/");
  assert.equal((await open(callback)).headers.get("location"), "/", "picking the account again on Google's page lands in the journal");

  const out = await open("/logout");
  assert.equal(out.headers.get("clear-site-data"), '"cache"', "signing out drops the browser's saved copies of your pages");
  assert.equal((await open("/login")).status, 200);
  assert.equal(embedded(await (await open("/")).text()).canEdit, false, "and the journal is read-only again");
  assert.equal((await open(callback)).status, 400, "an old sign-in link doesn't sign you back in");
});

test("every account has its own private journal", async () => {
  const { app, kv } = setup();
  const owner = browser(app);
  await signIn(owner, OWNER);
  await owner("/me", send("POST", { me: "Bilal" }));

  const friend = browser(app);
  assert.equal(await signIn(friend, "friend@example.com"), "/?welcome=1", "a new account is welcomed and asked for health data");
  const fresh = (await (await friend("/api/data")).json()) as { canEdit: boolean; data: { matches: unknown[] }; league: unknown; account: { email: string } };
  assert.equal(fresh.canEdit, true);
  assert.equal(fresh.account.email, "friend@example.com");
  assert.equal(fresh.data.matches.length, 0, "a new journal starts empty");
  assert.equal(fresh.league, null, "the league history is only the owner's");
  assert.equal((await friend("/me", send("POST", { me: "Usama" }))).status, 400);

  const t = Date.UTC(2026, 9, 1, 15, 0);
  const saved = await reply(await friend("/api/matches", send("POST", { sport: "padel", startedAt: t, endedAt: t + 80 * 60_000, opponents: ["Hamza", "Saad"], scores: [[6, 2], [6, 3]] })));
  assert.equal(saved.ok, true, saved.message);
  assert.equal(saved.state.data.matches.length, 1);
  assert.ok([...kv.data.keys()].some((k) => k.startsWith("pj:u:sub-friend@example.com:journal")), "stored under the friend's own keys");

  const ownerView = (await (await owner("/api/data")).json()) as { data: { matches: { id: string }[] } };
  assert.equal(ownerView.data.matches.length, 22);
  assert.ok(!ownerView.data.matches.some((m) => m.id === saved.id), "the owner can't see the friend's match");
  const demo = (await (await browser(app)("/api/data")).json()) as { data: { matches: { id: string }[] } };
  assert.ok(!demo.data.matches.some((m) => m.id === saved.id), "nor can visitors");
  const friendDemo = (await (await friend("/api/data?demo=1")).json()) as { canEdit: boolean; data: { matches: unknown[] } };
  assert.equal(friendDemo.canEdit, false, "the friend can look at the demo, read-only");
  assert.equal(friendDemo.data.matches.length, 22);
  const ownersMatch = encodeURIComponent(ownerView.data.matches[0].id);
  assert.equal((await friend(`/api/matches/${ownersMatch}`, { method: "DELETE", headers: { origin: BASE } })).status, 400, "and can't touch the owner's matches");

  const other = browser(app);
  const start = new URL((await other("/auth/google")).headers.get("location")!);
  const bad = await other(`/oauth/callback?state=${start.searchParams.get("state")}&code=signin:x@example.com:another-app`);
  assert.equal(bad.status, 500, "an ID token issued to another app is refused");
  assert.equal((await other("/sync", post)).status, 401);
});

test("live padel and golf keep their point and hole times", async () => {
  const { open } = setup();
  await signIn(open, "player@example.com");
  const t = Date.UTC(2026, 9, 2, 15, 0);
  const points = Array.from({ length: 48 }, (_, i) => ({ g: i < 24 ? 1 : 2, w: i % 3 === 0 ? "b" : "a", at: t + i * 60_000 }));
  const padel = await reply(await open("/api/matches", send("POST", { sport: "padel", startedAt: t, endedAt: t + 50 * 60_000, opponents: ["A", "B"], scores: [[6, 1], [6, 2]], points })));
  assert.equal(padel.ok, true, padel.message);
  const day = t + 86_400_000;
  const golf = await reply(
    await open(
      "/api/matches",
      send("POST", {
        sport: "golf",
        startedAt: day,
        endedAt: day + 60 * 60_000,
        golf: { holes: 18, strokes: 13, perHole: [4, 5, 4], holeEnds: [day + 15 * 60_000, day + 30 * 60_000, day + 45 * 60_000] },
      }),
    ),
  );
  assert.equal(golf.ok, true, golf.message);
  const round = golf.state.data.matches.find((m: { id: string }) => m.id === golf.id);
  assert.equal(round.strokes.strokes, 13, "a round stopped after three holes still saves");
  assert.equal(round.strokes.holeEnds.length, 3);
  assert.equal(golf.state.entries[padel.id].points.length, 48);
});

test("a live-scored match joins the rally analysis", async () => {
  const { open } = setup();
  await signIn(open, OWNER);
  await open("/me", send("POST", { me: "Bilal" }));
  const t = Date.UTC(2026, 9, 6, 14, 0);
  // 11-9 then 11-4, alternating points so no game ends early.
  const points: { g: number; w: string; at: number }[] = [];
  const game = (g: number, a: number, b: number) => {
    const seq: string[] = [];
    while (a + b > 0) {
      if (b > 0 && (seq.length % 2 === 1 || a === 0)) {
        seq.push("b");
        b--;
      } else {
        seq.push("a");
        a--;
      }
    }
    for (const w of seq) points.push({ g, w, at: t + points.length * 20_000 });
  };
  game(1, 11, 9);
  game(2, 11, 4);
  const saved = await reply(await open("/api/matches", send("POST", { sport: "squash", startedAt: t, endedAt: t + points.length * 20_000 + 60_000, opponents: ["Usama"], points })));
  assert.equal(saved.ok, true, saved.message);
  const m = saved.state.data.matches.find((x: { id: string }) => x.id === saved.id);
  assert.deepEqual(m.score, [[11, 9], [11, 4]]);
  assert.equal(m.rallies, true);
  const sv = saved.state.data.sessions.find((x: { id: string }) => x.id === saved.id);
  assert.equal(sv.rallies.length, 35);
});

test("only your own matches are kept", async () => {
  const { open, net } = setup();
  await signIn(open, OWNER);
  const picked = await reply(await open("/me", send("POST", { me: "Bilal" })));
  assert.equal(picked.ok, true, picked.message);
  const matches = picked.state.data.matches;
  assert.equal(matches.length, 22);
  assert.ok(matches.every((m: { opponents: string[] }) => m.opponents.length === 1 && !m.opponents.includes("Bilal")));
  assert.ok(picked.state.data.sessions.every((s: { players: { name: string }[] }) => s.players.some((p) => p.name === "Bilal")));
  assert.equal(net.calls.filter((c) => c.startsWith("scores.test")).length, 1, "the scoring app is only asked once");
  await open("/sync", post);
  assert.equal(net.calls.filter((c) => c.startsWith("scores.test")).length, 1, "syncing no longer reads the scoring app");
});

test("connect Google Health, sync, and get heart rate on your matches", async () => {
  const { open, kv, net } = setup();
  await signIn(open, OWNER);

  const start = await open("/connect");
  assert.equal(start.status, 302);
  const google = new URL(start.headers.get("location")!);
  assert.equal(google.origin, "https://accounts.google.com");
  assert.equal(google.searchParams.get("redirect_uri"), `${BASE}/oauth/callback`);

  const forged = await open(`/oauth/callback?state=not-the-state&code=good-code`);
  assert.equal(forged.status, 400, "a callback without our state is refused");
  const again = new URL((await open("/connect")).headers.get("location")!);
  const back = await open(`/oauth/callback?state=${again.searchParams.get("state")}&code=good-code`);
  assert.equal(back.status, 303);
  assert.match(decodeURIComponent(back.headers.get("location")!), /Google Health connected/);
  assert.ok(kv.data.has("pj:token"), "the owner's journal keeps its original keys");

  assert.equal((await open("/me", form({ me: "Usama" }))).status, 303, "the old form post still works");
  const synced = await reply(await open("/sync", post));
  assert.equal(synced.ok, true, synced.message);
  assert.equal(synced.pending, 0);

  const state = embedded(await (await open("/")).text());
  assert.equal(state.data.me.name, "Usama");
  assert.ok(state.data.quality.withHr >= 15, `${state.data.quality.withHr} matches with heart rate`);
  const efficient = state.data.matches.filter((m: { efficiency: unknown }) => m.efficiency);
  assert.ok(efficient.length >= 15, `${efficient.length} matches with efficiency`);
  assert.ok([...kv.data.keys()].some((k) => k.startsWith("pj:hr:")), "heart rate stored per day");

  // A second sync only lists workouts; heart rate that's already in isn't downloaded again.
  const before = net.calls.length;
  await open("/sync", post);
  const hrCalls = net.calls.slice(before).filter((c) => c.includes("/dataTypes/heart-rate/")).length;
  assert.equal(hrCalls, 0);
});

test("log a match with how it felt, then edit and delete it", async () => {
  const { open } = setup();
  await signIn(open, OWNER);
  const t = Date.UTC(2026, 9, 1, 15, 0);
  const padel = { sport: "padel", startedAt: t, endedAt: t + 85 * 60_000, utcOffsetMinutes: 300, partner: "Ali", opponents: ["Hamza", "Saad"] };

  const draw = await open("/api/matches", send("POST", { ...padel, scores: [[6, 6]] }));
  assert.equal(draw.status, 400);
  assert.match((await reply(draw)).message, /can't be a draw/);
  const asForm = await open("/api/matches", form({ sport: "padel" }));
  assert.equal(asForm.status, 400, "the API only takes JSON");

  const saved = await reply(await open("/api/matches", send("POST", { ...padel, scores: [[6, 4], [3, 6], [7, 5]], note: { text: "Felt sharp", rpe: 6 } })));
  assert.equal(saved.ok, true, saved.message);
  const match = saved.state.data.matches.find((m: { id: string }) => m.id === saved.id);
  assert.equal(match.sport, "padel");
  assert.equal(match.result, "win");
  assert.equal(match.partner, "Ali");
  assert.deepEqual(match.opponents, ["Hamza", "Saad"]);
  assert.deepEqual(saved.state.notes[saved.id], { text: "Felt sharp", rpe: 6, updatedAt: saved.state.notes[saved.id].updatedAt });

  const note = await reply(await open(`/api/notes/${saved.id}`, send("PUT", { text: "Legs heavy in set 2", rpe: 8 })));
  assert.equal(note.notes[saved.id].rpe, 8);

  const edited = await reply(await open("/api/matches", send("POST", { ...padel, id: saved.id, scores: [[4, 6], [3, 6]] })));
  assert.equal(edited.id, saved.id);
  assert.equal(edited.state.data.matches.filter((m: { sport: string }) => m.sport === "padel").length, 1);
  assert.equal(edited.state.data.matches.find((m: { id: string }) => m.id === saved.id).result, "loss");

  const golf = await reply(
    await open("/api/matches", send("POST", { sport: "golf", startedAt: t + 86_400_000, endedAt: t + 86_400_000 + 130 * 60_000, golf: { holes: 9, strokes: 44, par: 36, course: "DHA" } })),
  );
  assert.deepEqual(golf.state.data.matches.find((m: { id: string }) => m.id === golf.id).strokes, { course: "DHA", holes: 9, strokes: 44, par: 36, perHole: null, holeEnds: null });

  const gone = await reply(await open(`/api/matches/${saved.id}`, { method: "DELETE", headers: { origin: BASE } }));
  assert.equal(gone.ok, true);
  assert.ok(!gone.state.data.matches.some((m: { id: string }) => m.id === saved.id));
  assert.equal(gone.state.notes[saved.id], undefined, "its note goes too");
  assert.equal((await open("/api/matches/csl:whatever", { method: "DELETE", headers: { origin: BASE } })).status, 400, "imported matches can't be deleted");
});

test("a logged match gets the heart rate of the watch workout picked for it", async () => {
  const session = syntheticMatch();
  const sim = simulateSession(session, mulberry32(4), {}, "a")!;
  // Whole milliseconds, as the API reports them.
  const recording = { ...sim.recording, id: "workout-1", start: Math.floor(sim.recording.start), end: Math.floor(sim.recording.end) };
  const wearable: WearableData = { provider: "test", syncedAt: 0, recordings: [recording], heartRate: sim.samples, daily: [] };
  const { open } = setup({}, { wearable });
  await signIn(open, OWNER);
  await connect(open);
  await open("/api/settings", send("PUT", { name: "Bilal" }));

  const found = await reply(await open(`/api/workouts?from=${recording.start - 3600_000}&to=${recording.end + 3600_000}`));
  assert.deepEqual((found as unknown as { workouts: { id: string }[] }).workouts.map((w) => w.id), ["workout-1"]);

  const saved = await reply(
    await open(
      "/api/matches",
      send("POST", {
        sport: "squash",
        // Typed a few minutes off; the workout's start and stop are used.
        startedAt: session.startedAt + 4 * 60_000,
        endedAt: session.endedAt! - 2 * 60_000,
        opponents: ["Bob"],
        scores: [[11, 9], [5, 11], [12, 10]],
        workoutId: "workout-1",
      }),
    ),
  );
  assert.equal(saved.ok, true, saved.message);
  const synced = await reply(await open("/sync", post));
  assert.equal(synced.ok, true, synced.message);
  const state = await reply(await open("/api/data"));
  const m = (state as unknown as { data: { matches: any[] } }).data.matches.find((x) => x.id === saved.id);
  assert.equal(m.startedAt, recording.start);
  assert.equal(m.endedAt, recording.end);
  assert.ok(m.hr && m.hr.avg > 100, "heart rate from the workout");
  assert.equal(m.tally.won, 28);
  assert.ok(m.efficiency.beatsPerUnit > 0);
  assert.equal(m.chart.segments.length, 3, "games placed on the clock");
});

test("AI insights: asked on request, cached, costed, and stopped at the monthly cap", async () => {
  const { open, net } = setup({ OPENAI_API_KEY: "sk-test", AI_MONTHLY_CAP_USD: "0.0005" });
  await signIn(open, OWNER);
  await open("/me", send("POST", { me: "Bilal" }));

  const first = await reply(await open("/api/ai", send("POST", { scope: "overview", sport: "all" })));
  assert.equal(first.ok, true, first.message);
  assert.equal(first.cached, false);
  assert.match(first.insight.text, /hold the T/);
  assert.equal(first.usage.month.requests, 1);
  assert.ok(Math.abs(first.usage.month.costUsd - 0.0006) < 1e-9, `cost ${first.usage.month.costUsd}`);

  const sent = net.openai[0];
  assert.equal(sent.model, "gpt-5.6-luna");
  assert.equal(sent.store, false, "nothing kept at OpenAI");
  assert.ok(sent.input.length < 2000, `a compact prompt (${sent.input.length} chars)`);

  const again = await reply(await open("/api/ai", send("POST", { scope: "overview", sport: "all" })));
  assert.equal(again.cached, true);
  assert.equal(net.openai.length, 1, "the same data isn't paid for twice");

  assert.equal(first.usage.budgetUsd, 0.0005, "the cap comes from AI_MONTHLY_CAP_USD");
  const data = (await (await open("/api/data")).json()) as { data: { matches: { id: string }[] } };
  const capped = await reply(await open("/api/ai", send("POST", { scope: "match", id: data.data.matches[0].id })));
  assert.equal(capped.ok, false);
  assert.match(capped.message, /allowance/);
  assert.equal(net.openai.length, 1);

  assert.equal((await open("/api/settings", send("PUT", { hrMax: 300 }))).status, 400);
  assert.equal((await open("/api/settings", send("PUT", { aiModel: "gpt-nope" }))).status, 400);
});

test("without an OpenAI key the AI explains how to switch it on", async () => {
  const { open } = setup();
  await signIn(open, OWNER);
  await open("/me", send("POST", { me: "Bilal" }));
  const res = await reply(await open("/api/ai", send("POST", { scope: "overview" })));
  assert.equal(res.ok, false);
  assert.match(res.message, /OPENAI_API_KEY/);
});

test("steps, sitting, walks and runs sync, and walks can be sorted, retimed, added and undone", async () => {
  const DAY = 86_400_000;
  const H = 3_600_000;
  const MIN = 60_000;
  // Yesterday, midnight on the tracker's clock (UTC+5).
  const y0 = Math.floor((Date.now() + TRACKER_OFFSET) / DAY) * DAY - TRACKER_OFFSET - DAY;
  const yesterday = new Date(y0 + TRACKER_OFFSET).toISOString().slice(0, 10);
  const walk = y0 + 17 * H;
  const run = walk + 40 * MIN;
  const minutes = (from: number, n: number, count: number) => Array.from({ length: n }, (_, i) => ({ t: from + i * MIN, count }));
  const activity: FakeActivity = {
    steps: [
      ...minutes(y0 + 8 * H, 10, 50),
      ...minutes(y0 + 12 * H, 20, 100),
      ...minutes(walk, 30, 110),
      ...minutes(run, 20, 170),
      // The phone in your pocket counted the walk too, its minutes out of step with the tracker's.
      ...minutes(walk + 20_000, 30, 108).map((s) => ({ ...s, phone: true })),
    ],
    sitting: [
      { start: y0 - 2 * H, end: y0 + 7 * H },
      { start: y0 + 9 * H, end: y0 + 11 * H },
      { start: y0 + 14 * H, end: y0 + 14 * H + 40 * MIN },
    ],
    sleep: [{ start: y0 - H, end: y0 + 6.5 * H }],
    walks: [
      { id: "walk-1", type: "WALKING", start: walk, end: walk + 30 * MIN, distanceM: 2500, steps: 3300 },
      { id: "run-1", type: "RUNNING", start: run, end: run + 20 * MIN, distanceM: 3200, steps: 3400 },
    ],
  };
  const heartRate: WearableData["heartRate"] = [];
  for (let t = walk - 5 * MIN; t < run + 25 * MIN; t += 5000) heartRate.push({ t, bpm: t >= run ? 150 : t < walk + 30 * MIN ? 112 : 95 });
  const wearable: WearableData = { provider: "test", syncedAt: 0, recordings: [], heartRate, daily: [] };
  const { app, open, net } = setup({}, { wearable, activity });
  await signIn(open, "walker@example.com");
  await connect(open);

  const synced = await reply(await open("/sync", post));
  assert.equal(synced.ok, true, synced.message);
  assert.match(synced.message, /2 walks and runs/);
  const data = ((await (await open("/api/data")).json()) as { data: { activity: any } }).data;
  const day = data.activity.days.find((d: { date: string }) => d.date === yesterday);
  assert.equal(day.steps, 9200, "the whole day's steps, from the tracker alone (the phone's aren't added)");
  assert.deepEqual(data.activity.stepSources.used, ["Fitbit Air"]);
  assert.deepEqual(day.sits, [[390, 420], [540, 660], [840, 880]], "sitting with sleep cut out, in local minutes");
  assert.equal(day.sitMinutes, 190);
  assert.equal(day.longestSit, 120);
  assert.equal(day.longSits, 1, "one sit of an hour or more");
  assert.equal(day.workoutSteps, 3400, "only the run counts until the walk is sorted");

  const byId = (a: any, id: string) => a.walks.find((w: { id: string }) => w.id === id);
  const w1 = byId(data.activity, "walk-1");
  assert.equal(w1.tag, "review", "a walk the tracker spotted waits to be sorted");
  assert.equal(w1.origin, "auto");
  assert.equal(w1.suggestion, "workout", "5 km/h at 110 steps a minute looks like a workout");
  assert.equal(w1.steps, 3300);
  assert.equal(w1.distanceKm, 2.5);
  assert.equal(w1.paceSecPerKm, 720);
  assert.ok(w1.hr && Math.abs(w1.hr.avg - 112) < 1, "heart rate from the walk's own window");
  assert.ok(w1.beatsPerKm > 0);
  assert.equal(w1.splits.length, 1);
  assert.equal(byId(data.activity, "run-1").tag, "workout", "runs count as workouts");

  const mall = await reply(await open("/api/walks", send("POST", { id: "walk-1", tag: "everyday", label: "Mall" })));
  assert.equal(mall.ok, true, mall.message);
  assert.equal(byId(mall.state.data.activity, "walk-1").label, "Mall");

  // Started 10 minutes late: its steps are counted again from the minutes, distance scaled to match.
  const retimed = await reply(await open("/api/walks", send("POST", { id: "walk-1", startedAt: walk + 10 * MIN, endedAt: walk + 30 * MIN })));
  const r1 = byId(retimed.state.data.activity, "walk-1");
  assert.equal(r1.edited, true);
  assert.equal(r1.steps, 2200);
  assert.equal(r1.distanceKm, 1.67);
  assert.equal(r1.label, "Mall", "what it was is kept");

  const added = await reply(await open("/api/walks", send("POST", { kind: "walk", startedAt: y0 + 12 * H, endedAt: y0 + 12 * H + 20 * MIN, tag: "workout", note: { text: "Lunch walk", rpe: 3 } })));
  assert.equal(added.ok, true, added.message);
  const mine = byId(added.state.data.activity, added.id);
  assert.equal(mine.origin, "manual");
  assert.equal(mine.steps, 2000, "steps from the tracker's minutes");
  assert.equal(mine.distanceFrom, "steps");
  assert.ok(Math.abs(mine.distanceKm - 1.52) < 0.01, `${mine.distanceKm} km from your usual stride`);
  assert.equal(added.state.notes[added.id].rpe, 3);
  assert.equal(added.state.data.activity.days.find((d: { date: string }) => d.date === yesterday).workoutSteps, 5400, "the run and the walk added");
  assert.equal((await open("/api/walks", send("POST", { id: added.id, tag: "hidden" }))).status, 400, "a walk you added is deleted, not hidden");

  const undone = await reply(await open("/api/walks/walk-1", { method: "DELETE", headers: { origin: BASE } }));
  const back = byId(undone.state.data.activity, "walk-1");
  assert.equal(back.steps, 3300);
  assert.equal(back.tag, "review", "undo goes back to the tracker's version");
  const gone = await reply(await open(`/api/walks/${added.id}`, { method: "DELETE", headers: { origin: BASE } }));
  assert.equal(byId(gone.state.data.activity, added.id), undefined);
  assert.equal(gone.state.notes[added.id], undefined, "its note goes too");

  assert.equal((await reply(await open("/api/notes/run-1", send("PUT", { text: "Easy", rpe: 4 })))).ok, true, "walks take notes too");
  const goal = await reply(await open("/api/settings", send("PUT", { sitGoalMin: 30 })));
  assert.equal(goal.state.data.activity.days.find((d: { date: string }) => d.date === yesterday).longSits, 3, "the sitting goal is yours to set");
  assert.equal((await open("/api/settings", send("PUT", { sitGoalMin: 5 }))).status, 400);
  assert.equal((await browser(app)("/api/walks", send("POST", { id: "walk-1", tag: "workout" }))).status, 401, "visitors can't sort walks");

  // A second sync downloads no heart rate again for walks that already have it.
  const before = net.calls.length;
  assert.equal((await reply(await open("/sync", post))).ok, true);
  assert.equal(net.calls.slice(before).filter((c) => c.includes("/dataTypes/heart-rate/")).length, 0);
});

test("a sync that runs out of time resumes where it stopped", async () => {
  const { open } = setup({ ME: "Usama" }, { syncBudgetMs: -1 });
  await signIn(open, OWNER);
  await connect(open);
  const first = await reply(await open("/sync", post));
  assert.equal(first.ok, true);
  assert.ok(first.pending > 0, "everything left for later");
});

test("without configuration it only shows setup help", async () => {
  const app = createApp({ kv: null, env: {} });
  const res = await app(new Request(`${BASE}/`));
  assert.equal(res.status, 503);
  const text = await res.text();
  assert.match(text, /SESSION_SECRET/);
  assert.match(text, /GOOGLE_CLIENT_ID/);
  assert.match(text, /Upstash for Redis/);
  const manifest = await app(new Request(`${BASE}/manifest.webmanifest`));
  assert.equal(manifest.status, 200, "the home-screen manifest needs no sign-in");
});

test("nightly sync needs the cron secret", async () => {
  const { app } = setup({ CRON_SECRET: "s3cret" });
  assert.equal((await app(new Request(`${BASE}/cron/sync`))).status, 401);
  const res = await app(new Request(`${BASE}/cron/sync`, { headers: { authorization: "Bearer s3cret" } }));
  assert.equal(res.status, 200);
  assert.equal((await reply(res)).ok, true);
});

test("cross-site requests that change things are rejected", async () => {
  const { open } = setup();
  await signIn(open, OWNER);
  assert.equal((await open("/sync", { method: "POST", headers: { origin: "https://evil.example" } })).status, 403);
  const del = await open("/api/matches/x", { method: "DELETE", headers: { origin: "https://evil.example" } });
  assert.equal(del.status, 403);
});
