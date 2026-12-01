// The hosted Performance Journal as one Web-standard request handler (Request → Response).
// The Vercel function and `npm run serve` both run this.
//
// Everyone signs in with Google and gets a private journal. The owner's journal (OWNER_EMAIL) is
// also shown, read-only, to anyone who isn't signed in: the public demo.
//
//   GET  /login, GET /auth/google, GET /logout  sign in with Google, sign out
//   GET  /                                      your journal (signed in), else the public demo
//   GET  /api/data                              the same data as JSON (?demo=1 for the demo)
//   POST /api/matches                           log a match, or edit one (the body carries its id)
//   DELETE /api/matches/:id                     delete a match you logged
//   PUT  /api/notes/:id                         how a match (or walk) felt: comment and effort (1-10)
//   POST /api/walks                             add a walk or run, or change one (what it was, times, distance)
//   DELETE /api/walks/:id                       delete a walk you added, or undo your changes to a tracked one
//   GET  /api/workouts?from=&to=                your watch workouts in a time range, to fill in times
//   POST /api/ai                                an AI read on one match or on recent form (OpenAI)
//   PUT  /api/settings                          name, max heart rate, sitting goal
//   POST /me                                    which player you are in the imported squash league (owner)
//   GET  /connect → Google → /oauth/callback    connect Google Health (Fitbit data)
//   POST /sync                                  pull watch data (matches, steps, sitting, walks), rebuild the analysis
//   GET  /cron/sync                             nightly sync of every journal (Vercel Cron, needs CRON_SECRET)
//   GET  /manifest.webmanifest, /icon.svg       lets a phone add the app to its home screen
import { createHash, randomBytes } from "node:crypto";
import { buildActivity, walkDates, type ActivityView } from "../analysis/activity.ts";
import { buildDataset, DATASET_VERSION, type Dataset } from "../analysis/dataset.ts";
import { AiError, ask, costUsd, DEFAULT_MODEL, modelInfo, type TokenCounts } from "../ai/openai.ts";
import { INSTRUCTIONS, matchPrompt, overviewPrompt } from "../ai/prompts.ts";
import { renderApp, type AppState, type UsageSummary } from "../dashboard/render.ts";
import { entryToSession, InputError, parseEntry, parseNote, SPORTS, type Sport } from "../journal/entries.ts";
import { isUnchanged, parseWalk, type WalkEntry } from "../journal/walks.ts";
import type { Session, WearableData } from "../model.ts";
import { fetchLeagueState, toSessions, type LeagueState } from "../sources/club-squash-league.ts";
import { createClient } from "../sources/google-health/client.ts";
import {
  buildAuthUrl,
  buildSignInUrl,
  exchangeCode,
  pkcePair,
  ReconnectError,
  refresh,
  signInIdentity,
  type GoogleIdentity,
  type OAuthClient,
} from "../sources/google-health/oauth.ts";
import { googleHealthProvider } from "../sources/google-health/provider.ts";
import { syncActivity, type WalkWindow } from "../sync/activity-sync.ts";
import { syncWearable } from "../sync/wearable-sync.ts";
import type { Kv } from "./kv.ts";
import { loginPage, messagePage, setupPage } from "./pages.ts";
import { accounts, OWNER_PREFIX, parseSettings, repo, userPrefix, type AiUsage, type Repo, type SavedInsight, type Settings, type SyncStatus } from "./repo.ts";
import { parseCookies, sameText, setCookie, signer, type Signer } from "./session.ts";

export interface AppEnv {
  SESSION_SECRET?: string;
  /** Older deployments signed cookies with this; still accepted when SESSION_SECRET isn't set. */
  APP_PASSWORD?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  /** Your Google account: your journal is the public demo and keeps the squash league history. */
  OWNER_EMAIL?: string;
  /** e.g. https://my-journal.vercel.app — keeps Google's redirect address stable across deployments. */
  PUBLIC_URL?: string;
  SCORES_URL?: string;
  ME?: string;
  HR_MAX?: string;
  GAME_BREAK_SECONDS?: string;
  CRON_SECRET?: string;
  /** Turns on AI insights. */
  OPENAI_API_KEY?: string;
  /** Most each account can spend on AI a month, in US dollars (default 2). */
  AI_MONTHLY_CAP_USD?: string;
}

export interface AppDeps {
  /** null when no storage is configured: the app then only shows setup help. */
  kv: Kv | null;
  env: AppEnv;
  fetch?: typeof fetch;
  now?: () => number;
  log?: (msg: string) => void;
  /** After this long, a sync stops starting downloads and reports what's left (ms). */
  syncBudgetMs?: number;
}

/** One journal and who it belongs to. */
interface Journal {
  r: Repo;
  /** The owner's journal: the public demo, with the squash league history. */
  owner: boolean;
  /** Who's signed in, when it's their own journal. */
  account: GoogleIdentity | null;
}

const SESSION_COOKIE = "pj_session";
const OAUTH_COOKIE = "pj_oauth";
const SESSION_DAYS = 30;
const DEFAULT_SCORES_URL = "https://club-squash-league.vercel.app/api/state";
const DAY = 86_400_000;
/** Saved AI answers kept; the oldest go first. */
const MAX_INSIGHTS = 200;
/** Steps, sitting, walks and runs are kept from this date, or from a week before a journal's first sync if that's later. */
const ACTIVITY_FROM = "2026-11-30";

export function createApp(deps: AppDeps): (req: Request) => Promise<Response> {
  const { env } = deps;
  const doFetch = deps.fetch ?? fetch;
  const now = deps.now ?? Date.now;
  const log = deps.log ?? (() => {});
  const budgetMs = deps.syncBudgetMs ?? 45_000;
  const scoresUrl = env.SCORES_URL || DEFAULT_SCORES_URL;
  // Every account, the owner's included, uses the cheapest model.
  const modelIds = [DEFAULT_MODEL];
  const aiCap = num(env.AI_MONTHLY_CAP_USD) ?? 2;
  const ownerEmail = canonicalEmail(env.OWNER_EMAIL);
  const isOwnerEmail = (email: string) => ownerEmail !== null && canonicalEmail(email) === ownerEmail;

  const google: OAuthClient | null =
    env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET
      ? { clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET, fetch: doFetch }
      : null;

  return async (req) => {
    try {
      return await route(req);
    } catch (err) {
      if (err instanceof InputError) return json(400, { ok: false, message: err.message });
      log(`Unhandled error: ${(err as Error).stack ?? String(err)}`);
      if (new URL(req.url).pathname.startsWith("/api/")) return json(500, { ok: false, message: (err as Error).message });
      return html(500, messagePage("Something went wrong", (err as Error).message));
    }
  };

  async function route(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    // Public: they hold no data, and the phone fetches them without the sign-in cookie.
    if (path === "/manifest.webmanifest") return asset(JSON.stringify(MANIFEST), "application/manifest+json");
    if (path === "/icon.svg") return asset(ICON_SVG, "image/svg+xml");

    const secret = env.SESSION_SECRET || env.APP_PASSWORD;
    const missing = [
      !secret && "SESSION_SECRET: any long random string (it signs the sign-in cookies)",
      !google && "GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET from your Google Cloud OAuth client (used to sign in)",
      !deps.kv && "A Redis store: Storage → Create Database → Upstash for Redis, connected to this project",
    ].filter((m): m is string => Boolean(m));
    if (missing.length > 0) return html(503, setupPage(missing));

    const kv = deps.kv!;
    const sign = signer(secret!, now);
    const secure = url.protocol === "https:";
    const cookies = parseCookies(req.headers.get("cookie"));
    const isApi = path.startsWith("/api/");

    const session = sign.open<{ sub?: string; email?: string; name?: string | null }>(cookies[SESSION_COOKIE]);
    const viewer: GoogleIdentity | null = session?.sub && session.email ? { sub: session.sub, email: session.email, name: session.name ?? null } : null;

    if (path === "/cron/sync") return cron(req, kv);
    // Signed in already (e.g. pressing Back after signing in): straight to the journal, never the sign-in page.
    if (path === "/login") return viewer ? redirect("/") : html(200, loginPage(url.searchParams.get("error") ?? undefined, Boolean(ownerEmail)));
    if (path === "/auth/google") return viewer ? redirect("/") : startSignIn(url, sign, secure);
    if (path === "/logout") return signOut(secure);
    if (path === "/oauth/callback") return callback(url, kv, sign, cookies, secure, viewer);

    const own = viewer ? journalOf(kv, viewer) : null;
    const demo: Journal | null = ownerEmail ? { r: repo(kv, OWNER_PREFIX), owner: true, account: null } : null;

    // Looking: your own journal when signed in, otherwise (or with ?demo) the owner's public one.
    const wantsDemo = url.searchParams.has("demo");
    if (req.method === "GET" && (path === "/" || path === "/api/data")) {
      const showOwn = own && !(wantsDemo && demo);
      const j = showOwn ? own : demo;
      if (!j) return path === "/" ? redirect("/login") : json(401, { ok: false, message: "Sign in to see your journal." });
      const st = await state(j, path === "/" ? url.searchParams.get("flash") : null, Boolean(showOwn), viewer);
      return path === "/" ? html(200, renderApp(st)) : json(200, st);
    }

    // Everything else is yours and needs you signed in.
    if (!own) {
      return req.method === "GET" && !isApi ? redirect("/login") : json(401, { ok: false, message: "Signed out. Reload the page and sign in again." });
    }
    // Session cookies are SameSite=Lax already; this also rejects any cross-site requests that change things.
    const origin = req.headers.get("origin");
    if (req.method !== "GET" && req.method !== "HEAD" && origin && origin !== url.origin) {
      return json(403, { ok: false, message: "Cross-site request blocked." });
    }

    if (isApi) {
      const [, , kind, id] = path.split("/");
      try {
        return await api(req, url, own, kind, id === undefined ? undefined : decodeURIComponent(id));
      } catch (err) {
        if (err instanceof ReconnectError || err instanceof AiError) return json(200, { ok: false, message: err.message });
        throw err;
      }
    }
    switch (`${req.method} ${path}`) {
      case "GET /connect":
        return connect(url, sign, secure);
      case "POST /sync":
        return json(200, await sync(own));
      case "POST /me":
        return saveMe(req, own);
      default:
        return html(404, messagePage("Not found", "There's nothing at this address."));
    }
  }

  function journalOf(kv: Kv, who: GoogleIdentity): Journal {
    const owner = isOwnerEmail(who.email);
    return { r: repo(kv, owner ? OWNER_PREFIX : userPrefix(who.sub)), owner, account: who };
  }

  async function api(req: Request, url: URL, j: Journal, kind: string, id: string | undefined): Promise<Response> {
    switch (`${req.method} ${kind}${id === undefined ? "" : "/:id"}`) {
      case "GET status":
        return json(200, { connected: Boolean(await j.r.token()), lastSync: await j.r.syncStatus() });
      case "POST matches":
        return saveMatch(req, j);
      case "DELETE matches/:id":
        return deleteMatch(j, id!);
      case "PUT notes/:id":
        return saveNote(req, j, id!);
      case "POST walks":
        return saveWalk(req, j);
      case "DELETE walks/:id":
        return deleteWalk(j, id!);
      case "GET workouts":
        return workouts(url, j);
      case "POST ai":
        return insight(req, j);
      case "PUT settings":
        return saveSettings(req, j);
      default:
        return json(404, { ok: false, message: "Not found." });
    }
  }

  function redirectUri(url: URL): string {
    return `${env.PUBLIC_URL?.replace(/\/+$/, "") || url.origin}/oauth/callback`;
  }

  /** Both Google flows (signing in, connecting Health) come back to /oauth/callback; the cookie says which. */
  function startOAuth(url: URL, sign: Signer, secure: boolean, purpose: "signin" | "health"): Response {
    const { verifier, challenge } = pkcePair();
    const state = randomBytes(16).toString("hex");
    const target = (purpose === "signin" ? buildSignInUrl : buildAuthUrl)(google!.clientId, redirectUri(url), state, challenge);
    return redirect(target, [setCookie(OAUTH_COOKIE, sign.seal({ state, verifier, purpose }, 600), { maxAgeSec: 600, secure })], 302);
  }

  function startSignIn(url: URL, sign: Signer, secure: boolean): Response {
    return startOAuth(url, sign, secure, "signin");
  }

  function connect(url: URL, sign: Signer, secure: boolean): Response {
    return startOAuth(url, sign, secure, "health");
  }

  /** Drops the session and the browser's saved copies of your pages, so Back can't show them signed out. */
  function signOut(secure: boolean): Response {
    const res = redirect("/", [setCookie(SESSION_COOKIE, "", { maxAgeSec: 0, secure })]);
    res.headers.set("clear-site-data", '"cache"');
    return res;
  }

  async function callback(url: URL, kv: Kv, sign: Signer, cookies: Record<string, string>, secure: boolean, viewer: GoogleIdentity | null): Promise<Response> {
    const clear = setCookie(OAUTH_COOKIE, "", { maxAgeSec: 0, secure });
    const saved = sign.open<{ state: string; verifier: string; purpose?: string }>(cookies[OAUTH_COOKIE]);
    const error = url.searchParams.get("error");
    if (error) {
      return saved?.purpose === "signin"
        ? redirect(`/login?error=${encodeURIComponent(`Google sign-in didn't complete (${error}).`)}`, [clear])
        : redirect(flashUrl(`Google didn't connect (${error}).`), [clear]);
    }
    if (!saved || saved.state !== url.searchParams.get("state")) {
      // Back to Google's account page after signing in, then picking an account again: you're already in.
      if (!saved && viewer) return redirect("/", [clear]);
      return html(400, messagePage("Sign-in expired", "That sign-in link has expired or didn't come from this app. Try again."), [clear]);
    }
    const code = url.searchParams.get("code") ?? "";

    if (saved.purpose === "signin") {
      const who = await signInIdentity(google!, code, redirectUri(url), saved.verifier, now());
      const isNew = await accounts(kv).remember({ sub: who.sub, email: who.email, name: who.name }, now());
      const ttl = SESSION_DAYS * 86_400;
      const session = setCookie(SESSION_COOKIE, sign.seal({ sub: who.sub, email: who.email, name: who.name }, ttl), { maxAgeSec: ttl, secure });
      // A new journal starts by asking for the health data it runs on.
      return redirect(isNew && !isOwnerEmail(who.email) ? "/?welcome=1" : "/", [clear, session]);
    }

    if (!viewer) return redirect("/login", [clear]);
    const j = journalOf(kv, viewer);
    const { token, missingScopes } = await exchangeCode(google!, code, redirectUri(url), saved.verifier);
    await j.r.saveToken(token);
    const message =
      missingScopes.length > 0
        ? "Connected, but some permissions were left unticked, so some data will be missing. Reconnect and tick all three."
        : "Google Health connected. Sync to pull your heart rate.";
    return redirect(flashUrl(message), [clear]);
  }

  async function currentMe(j: Journal): Promise<string | null> {
    return j.owner ? env.ME || (await j.r.me()) : null;
  }

  async function accessToken(r: Repo, force = false): Promise<string> {
    let token = await r.token();
    if (!token || !google) throw new ReconnectError("Google Health isn't connected. Connect it in Settings.");
    if (force || token.expires_at - 60_000 < now()) {
      token = await refresh(google, token);
      await r.saveToken(token);
    }
    return token.access_token;
  }

  /** The owner's squash league history, fetched from the scoring app only if it was never imported. */
  async function league(j: Journal): Promise<LeagueState | null> {
    if (!j.owner) return null;
    const stored = await j.r.scores();
    if (stored) return stored;
    try {
      const state = await fetchLeagueState(scoresUrl, doFetch);
      await j.r.saveScores(state);
      return state;
    } catch (err) {
      log(`League import skipped: ${(err as Error).message}`);
      return null;
    }
  }

  /** Your matches: the league ones you played (nobody else's) plus the ones you logged. */
  async function mySessions(j: Journal, wearable: WearableData | null): Promise<{ sessions: Session[]; me: string | null }> {
    const [state, journal, settings, leagueMe] = await Promise.all([league(j), j.r.journal(), j.r.settings(), currentMe(j)]);
    const player = leagueMe ? state?.players.find((p) => p.name.toLowerCase() === leagueMe.toLowerCase()) : undefined;
    const me = { id: player?.id ?? "me", name: player?.name ?? settings.name ?? "Me" };
    const fromLeague = player && state ? toSessions(state).filter((s) => s.participants.some((p) => p.id === player.id)) : [];
    const logged = journal.map((e) => entryToSession(e, me, wearable?.recordings ?? []));
    const sessions = [...fromLeague, ...logged].sort((a, b) => a.startedAt - b.startedAt);
    return { sessions, me: sessions.length > 0 ? me.name : null };
  }

  function analyse(sessions: Session[], wearable: WearableData | null, me: string | null, settings: Settings): Dataset {
    const opts = { hrMax: settings.hrMax ?? num(env.HR_MAX), breakSec: num(env.GAME_BREAK_SECONDS) ?? 90, onlyMine: true };
    try {
      return buildDataset(sessions, wearable, { ...opts, me: me ?? undefined, players: me ? [me] : [] });
    } catch (err) {
      log(`Analysis without a player: ${(err as Error).message}`);
      return buildDataset([], wearable, opts);
    }
  }

  async function rebuild(j: Journal, wearable?: WearableData | null): Promise<Dataset> {
    const w = wearable === undefined ? await j.r.wearable() : wearable;
    const { sessions, me } = await mySessions(j, w);
    const settings = await j.r.settings();
    const data = analyse(sessions, w, me, settings);
    data.activity = await activityView(j, w, data, settings);
    await j.r.saveDataset(data);
    return data;
  }

  /** Steps, sitting, walks and runs, next to the matches already analysed (a walk during one is part of it). */
  async function activityView(j: Journal, w: WearableData | null, data: Dataset, settings: Settings): Promise<ActivityView | null> {
    const [activity, entries] = await Promise.all([j.r.activity(), j.r.walkEntries()]);
    if (!activity && Object.keys(entries).length === 0) return null;
    return buildActivity({
      activity,
      entries,
      stepMinutes: await j.r.stepMinutes(walkDates(activity, entries)),
      heartRate: w?.heartRate ?? [],
      daily: w?.daily ?? [],
      hrMax: data.hrMax,
      sitGoalMin: settings.sitGoalMin,
      matches: data.matches,
    });
  }

  /** After a change to walks or the sitting goal: only the activity part is worked out again. */
  async function rebuildActivity(j: Journal): Promise<void> {
    const stored = await j.r.dataset();
    if (!stored || stored.version !== DATASET_VERSION) {
      await rebuild(j);
      return;
    }
    stored.activity = await activityView(j, await j.r.wearable(), stored, await j.r.settings());
    await j.r.saveDataset(stored);
  }

  function activitySince(): string {
    const weekAgo = new Date(now() - 7 * DAY).toISOString().slice(0, 10);
    return weekAgo > ACTIVITY_FROM ? weekAgo : ACTIVITY_FROM;
  }

  async function dataset(j: Journal): Promise<Dataset> {
    const stored = await j.r.dataset();
    return stored && stored.version === DATASET_VERSION ? stored : rebuild(j);
  }

  async function state(j: Journal, flash: string | null, canEdit = true, viewer: GoogleIdentity | null = j.account): Promise<AppState> {
    const { r } = j;
    const data = await dataset(j);
    const [token, lastSync, settings, notes, journal, scores, leagueMe, usage, insights, walkEntries] = await Promise.all([
      r.token(),
      r.syncStatus(),
      r.settings(),
      r.notes(),
      r.journal(),
      j.owner ? r.scores() : null,
      currentMe(j),
      r.aiUsage(),
      r.aiInsights(),
      r.walkEntries(),
    ]);
    return {
      data,
      hosted: true,
      canEdit,
      account: viewer ? { email: viewer.email, name: viewer.name } : null,
      demo: !canEdit && ownerEmail !== null,
      name: settings.name ?? leagueMe ?? (canEdit ? (j.account?.name?.split(" ")[0] ?? null) : null),
      notes,
      entries: Object.fromEntries(journal.map((e) => [e.id, e])),
      walkEntries,
      league: scores ? { players: scores.players.map((p) => p.name).sort(), me: leagueMe, locked: Boolean(env.ME) } : null,
      google: { configured: Boolean(google), connected: Boolean(token), lastSync },
      ai: {
        configured: Boolean(env.OPENAI_API_KEY),
        models: modelIds.map(modelInfo),
        usage: usageSummary(usage, settings),
        insights,
      },
      settings,
      flash,
    };
  }

  async function sync(j: Journal, deadline = now() + budgetMs): Promise<SyncStatus> {
    try {
      let wearable = await j.r.wearable();
      const { sessions } = await mySessions(j, wearable);
      let pending = 0;
      let note = "";
      if (google && (await j.r.token())) {
        const client = createClient({ getAccessToken: (force) => accessToken(j.r, force), fetch: doFetch });
        const provider = googleHealthProvider(client, log);
        const changedDays: string[] = [];
        if (sessions.length > 0) {
          const result = await syncWearable(provider, sessions, wearable ?? undefined, { mine: () => true, deadline, log });
          wearable = result.data;
          pending += result.pending;
          changedDays.push(...result.changedDays);
        }
        // Everyday activity: steps, sitting, and walks and runs with their heart rate.
        const [previous, entries] = await Promise.all([j.r.activity(), j.r.walkEntries()]);
        const act = await syncActivity(
          provider,
          previous,
          { heartRate: wearable?.heartRate ?? [], fetched: wearable?.fetched ?? [] },
          { now: now(), since: activitySince(), windows: walkWindows(entries), deadline, log },
        );
        wearable = { ...(wearable ?? { provider: provider.id, recordings: [], daily: [] }), syncedAt: now(), heartRate: act.heartRate, fetched: act.fetched };
        pending += act.pending;
        await j.r.saveWearable(wearable, [...changedDays, ...act.changedDays]);
        await j.r.saveActivity(act.activity, act.stepMinutes);
      } else {
        note = " Connect Google Health to add your heart rate.";
      }
      // Logged matches snap to watch workouts found just now, so the sessions are rebuilt.
      const data = await rebuild(j, wearable);
      const q = data.quality;
      const walks = (data.activity?.walks ?? []).filter((w) => w.tag !== "hidden" && !w.partOf).length;
      const status: SyncStatus = {
        at: now(),
        ok: true,
        pending,
        message:
          `${q.matches} matches, ${q.withHr} with heart rate` +
          (walks > 0 ? `; ${walks} ${walks === 1 ? "walk or run" : "walks and runs"}.` : ".") +
          (pending > 0 ? ` ${pending} workout(s) still downloading.` : "") +
          note,
      };
      await j.r.saveSyncStatus(status);
      return status;
    } catch (err) {
      log(`Sync failed: ${(err as Error).stack ?? String(err)}`);
      const message = err instanceof ReconnectError ? err.message : `Sync failed: ${(err as Error).message.split("\n")[0]}`;
      const status: SyncStatus = { at: now(), ok: false, pending: 0, message };
      await j.r.saveSyncStatus(status).catch(() => {});
      return status;
    }
  }

  async function saveMatch(req: Request, j: Journal): Promise<Response> {
    const input = (await readJson(req)) as Record<string, unknown>;
    const journal = await j.r.journal();
    const id = typeof input.id === "string" && input.id ? input.id : null;
    const existing = id ? journal.find((e) => e.id === id) : undefined;
    if (id && !existing) throw new InputError("That match no longer exists. Reload the page.");
    const entry = parseEntry(input, now(), existing);
    const note = input.note === undefined ? null : parseNote(input.note, now());
    await j.r.saveJournal(existing ? journal.map((e) => (e.id === entry.id ? entry : e)) : [...journal, entry]);
    if (note) {
      const notes = await j.r.notes();
      if (note.text || note.rpe !== null) notes[entry.id] = note;
      else delete notes[entry.id];
      await j.r.saveNotes(notes);
    }
    await rebuild(j);
    return json(200, { ok: true, id: entry.id, state: await state(j, null) });
  }

  async function deleteMatch(j: Journal, id: string): Promise<Response> {
    const journal = await j.r.journal();
    if (!journal.some((e) => e.id === id)) throw new InputError("Only matches you logged here can be deleted.");
    await j.r.saveJournal(journal.filter((e) => e.id !== id));
    const [notes, insights] = await Promise.all([j.r.notes(), j.r.aiInsights()]);
    if (notes[id]) {
      delete notes[id];
      await j.r.saveNotes(notes);
    }
    if (insights[`match:${id}`]) {
      delete insights[`match:${id}`];
      await j.r.saveAiInsights(insights);
    }
    await rebuild(j);
    return json(200, { ok: true, state: await state(j, null) });
  }

  async function saveNote(req: Request, j: Journal, id: string): Promise<Response> {
    const note = parseNote(await readJson(req), now());
    const data = await dataset(j);
    if (!data.matches.some((m) => m.id === id) && !data.activity?.walks.some((w) => w.id === id)) {
      throw new InputError("That isn't in your journal.");
    }
    const notes = await j.r.notes();
    if (note.text || note.rpe !== null) notes[id] = note;
    else delete notes[id];
    await j.r.saveNotes(notes);
    return json(200, { ok: true, notes });
  }

  async function saveSettings(req: Request, j: Journal): Promise<Response> {
    const current = await j.r.settings();
    const next = parseSettings(await readJson(req), current, modelIds);
    await j.r.saveSettings(next);
    if (next.hrMax !== current.hrMax || next.name !== current.name) await rebuild(j);
    else if (next.sitGoalMin !== current.sitGoalMin) await rebuildActivity(j);
    return json(200, { ok: true, state: await state(j, null) });
  }

  /** Add a walk or run, or change one: what it was, its times, distance, how it felt. */
  async function saveWalk(req: Request, j: Journal): Promise<Response> {
    const input = (await readJson(req)) as Record<string, unknown>;
    const [entries, activity] = await Promise.all([j.r.walkEntries(), j.r.activity()]);
    const id = typeof input.id === "string" && input.id ? input.id : null;
    const tracked = id ? (activity?.walks.find((w) => w.id === id) ?? null) : null;
    const existing = id ? entries[id] : undefined;
    if (id && !tracked && existing?.source !== "manual") throw new InputError("That walk is no longer in your journal. Reload the page.");
    const entry = parseWalk(input, now(), existing, tracked);
    if (isUnchanged(entry)) delete entries[entry.id];
    else entries[entry.id] = entry;
    await j.r.saveWalkEntries(entries);
    if (input.note !== undefined) {
      const note = parseNote(input.note, now());
      const notes = await j.r.notes();
      if (note.text || note.rpe !== null) notes[entry.id] = note;
      else delete notes[entry.id];
      await j.r.saveNotes(notes);
    }
    await rebuildActivity(j);
    return json(200, { ok: true, id: entry.id, state: await state(j, null) });
  }

  /** A walk you added goes; for one the tracker recorded, your changes go and its own data is back. */
  async function deleteWalk(j: Journal, id: string): Promise<Response> {
    const entries = await j.r.walkEntries();
    const entry = entries[id];
    if (!entry) throw new InputError("There's nothing to undo for that walk.");
    delete entries[id];
    await j.r.saveWalkEntries(entries);
    if (entry.source === "manual") {
      const notes = await j.r.notes();
      if (notes[id]) {
        delete notes[id];
        await j.r.saveNotes(notes);
      }
    }
    await rebuildActivity(j);
    return json(200, { ok: true, state: await state(j, null) });
  }

  async function saveMe(req: Request, j: Journal): Promise<Response> {
    const asJson = (req.headers.get("content-type") ?? "").includes("application/json");
    const name = asJson
      ? String(((await readJson(req)) as { me?: unknown }).me ?? "")
      : String((await req.formData()).get("me") ?? "");
    const fail = (message: string) => (asJson ? json(400, { ok: false, message }) : redirect(flashUrl(message)));
    if (!j.owner) return fail("Only the owner's journal has the squash league history.");
    if (env.ME) return fail(`ME is set to ${env.ME} in the environment variables; change it there.`);
    const state0 = await league(j);
    if (name && !state0?.players.some((p) => p.name === name)) return fail("That player isn't in the league.");
    await j.r.saveMe(name);
    await rebuild(j);
    const message = name ? `Saved: you're ${name}. Only your matches are shown.` : "Cleared.";
    return asJson ? json(200, { ok: true, message, state: await state(j, null) }) : redirect(flashUrl(message));
  }

  /** Watch workouts in [from, to), straight from Google Health, so the log form can use their times. */
  async function workouts(url: URL, j: Journal): Promise<Response> {
    const from = Number(url.searchParams.get("from"));
    const to = Number(url.searchParams.get("to"));
    if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from || to - from > 3 * DAY) {
      throw new InputError("Ask for at most three days of workouts.");
    }
    if (!google || !(await j.r.token())) return json(200, { ok: true, connected: false, workouts: [] });
    const client = createClient({ getAccessToken: (force) => accessToken(j.r, force), fetch: doFetch });
    const found = await googleHealthProvider(client, log).recordings({ from, to });
    const journal = await j.r.journal();
    return json(200, {
      ok: true,
      connected: true,
      workouts: found.map((w) => ({
        id: w.id,
        name: w.name,
        type: w.type,
        start: w.start,
        end: w.end,
        avgHr: w.summary.avgHr ?? null,
        calories: w.summary.calories ?? null,
        usedBy: journal.find((e) => e.workoutId === w.id)?.id ?? null,
      })),
    });
  }

  function usageSummary(usage: Record<string, AiUsage>, settings: Settings): UsageSummary {
    const total = emptyUsage();
    for (const u of Object.values(usage)) addUsage(total, u, u.costUsd, u.requests);
    return { model: DEFAULT_MODEL, budgetUsd: aiCap, month: usage[monthOf(now())] ?? emptyUsage(), total };
  }

  async function insight(req: Request, j: Journal): Promise<Response> {
    if (!env.OPENAI_API_KEY) {
      return json(200, { ok: false, message: "The AI coach isn't switched on for this site (OPENAI_API_KEY isn't set)." });
    }
    const body = (await readJson(req)) as { scope?: unknown; id?: unknown; sport?: unknown };
    const [data, settings, notes, saved, usage] = await Promise.all([dataset(j), j.r.settings(), j.r.notes(), j.r.aiInsights(), j.r.aiUsage()]);
    const name = settings.name ?? (await currentMe(j)) ?? j.account?.name ?? null;

    let key: string;
    let input: string;
    if (body.scope === "match") {
      const m = data.matches.find((x) => x.id === body.id);
      if (!m) throw new InputError("That match isn't in your journal.");
      const before = data.matches.filter((x) => x.sport === m.sport && x.startedAt < m.startedAt && x.opponents.join() === m.opponents.join());
      key = `match:${m.id}`;
      input = matchPrompt(m, {
        name,
        usual: data.summaries[m.sport],
        note: notes[m.id],
        hrMax: data.hrMax,
        headToHead: before.length > 0 ? { won: before.filter((x) => x.result === "win").length, lost: before.filter((x) => x.result === "loss").length } : null,
      });
    } else {
      const sport = SPORTS.includes(body.sport as Sport) ? (body.sport as Sport) : "all";
      const matches = data.matches.filter((m) => sport === "all" || m.sport === sport);
      if (matches.length === 0) throw new InputError("Log a match first.");
      key = `overview:${sport}`;
      input = overviewPrompt(matches, { name, sport, summaries: data.summaries, notes, activity: data.activity ?? null, now: now() });
    }

    const model = DEFAULT_MODEL;
    const hash = createHash("sha256").update(`${model}\n${INSTRUCTIONS}\n${input}`).digest("hex").slice(0, 16);
    // Same data, same model: the saved answer is all a new request would give.
    if (saved[key]?.hash === hash) return json(200, { ok: true, insight: saved[key], cached: true, usage: usageSummary(usage, settings) });

    const month = monthOf(now());
    if ((usage[month]?.costUsd ?? 0) >= aiCap) {
      return json(200, { ok: false, message: `You've used this month's AI allowance ($${aiCap.toFixed(2)}). It resets on the 1st.` });
    }

    const answer = await ask({ apiKey: env.OPENAI_API_KEY, model, instructions: INSTRUCTIONS, input, fetch: doFetch });
    const cost = costUsd(model, answer.tokens);
    const bucket = usage[month] ?? emptyUsage();
    addUsage(bucket, answer.tokens, cost, 1);
    usage[month] = bucket;
    await j.r.saveAiUsage(usage);
    if (!answer.text) {
      return json(200, { ok: false, message: "The AI ran out of room before it answered. Try again.", usage: usageSummary(usage, settings) });
    }

    const result: SavedInsight = { text: answer.text, at: now(), model, hash, costUsd: cost, complete: answer.complete };
    saved[key] = result;
    const keep = Object.entries(saved).sort((a, b) => b[1].at - a[1].at).slice(0, MAX_INSIGHTS);
    await j.r.saveAiInsights(Object.fromEntries(keep));
    return json(200, { ok: true, insight: result, cached: false, usage: usageSummary(usage, settings) });
  }

  /** Every journal with Google Health connected, the owner's first, until the time runs out. */
  async function cron(req: Request, kv: Kv): Promise<Response> {
    const auth = req.headers.get("authorization") ?? "";
    if (!env.CRON_SECRET || !sameText(auth, `Bearer ${env.CRON_SECRET}`)) {
      return json(401, { ok: false, message: "Nightly sync is off. Set CRON_SECRET to turn it on." });
    }
    const deadline = now() + budgetMs;
    const journals: Journal[] = [];
    if (ownerEmail) journals.push({ r: repo(kv, OWNER_PREFIX), owner: true, account: null });
    for (const a of Object.values(await accounts(kv).all())) {
      if (!isOwnerEmail(a.email)) journals.push({ r: repo(kv, userPrefix(a.sub)), owner: false, account: { sub: a.sub, email: a.email, name: a.name } });
    }
    const results: SyncStatus[] = [];
    for (const j of journals) {
      if (now() > deadline) break;
      if (!(await j.r.token())) continue;
      results.push(await sync(j, deadline));
    }
    return json(200, { ok: results.every((s) => s.ok), synced: results.length });
  }
}

async function readJson(req: Request): Promise<unknown> {
  // Requiring JSON also means a plain cross-site form can't reach these endpoints.
  if (!(req.headers.get("content-type") ?? "").includes("application/json")) throw new InputError("Expected JSON.");
  const text = await req.text();
  if (text.length > 100_000) throw new InputError("That's too much data in one go.");
  try {
    return JSON.parse(text);
  } catch {
    throw new InputError("Couldn't read that request.");
  }
}

function emptyUsage(): AiUsage {
  return { requests: 0, input: 0, cached: 0, output: 0, reasoning: 0, costUsd: 0 };
}

function addUsage(into: AiUsage, t: TokenCounts, cost: number, requests: number): void {
  into.requests += requests;
  into.input += t.input;
  into.cached += t.cached;
  into.output += t.output;
  into.reasoning += t.reasoning;
  into.costUsd = Math.round((into.costUsd + cost) * 1e6) / 1e6;
}

const monthOf = (t: number) => new Date(t).toISOString().slice(0, 7);

function flashUrl(message: string): string {
  return `/?flash=${encodeURIComponent(message)}`;
}

/** Walk times that aren't the tracker's (changed, or a walk added by hand), so their heart rate is fetched too. */
function walkWindows(entries: Record<string, WalkEntry>): WalkWindow[] {
  return Object.values(entries).flatMap((e) => (e.startedAt !== null && e.endedAt !== null ? [{ id: e.id, start: e.startedAt, end: e.endedAt }] : []));
}

/** An email as Google matches it: any case, stray quotes ignored, and Gmail ignores dots and +tags. */
function canonicalEmail(raw: string | undefined): string | null {
  const email = raw?.trim().replace(/^["'<\s]+|["'>\s]+$/g, "").toLowerCase();
  if (!email) return null;
  const [user, domain] = email.split("@");
  return domain === "gmail.com" || domain === "googlemail.com" ? `${user.split("+")[0].replace(/\./g, "")}@gmail.com` : email;
}

function num(v: string | undefined): number | undefined {
  const n = Number(v);
  return v && Number.isFinite(n) ? n : undefined;
}

const MANIFEST = {
  name: "Performance Journal",
  short_name: "Journal",
  description: "Your matches and heart rate in one place.",
  start_url: "/",
  scope: "/",
  display: "standalone",
  background_color: "#121411",
  theme_color: "#121411",
  icons: [{ src: "/icon.svg", sizes: "any", type: "image/svg+xml", purpose: "any maskable" }],
};

const ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><rect width="512" height="512" rx="112" fill="#121411"/><path d="M92 272h78l40-92 56 176 44-120 28 36h82" fill="none" stroke="#c6f432" stroke-width="36" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

const SECURITY_HEADERS = {
  "cache-control": "no-store",
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  "referrer-policy": "same-origin",
};

function withCookies(headers: Record<string, string>, cookies: string[]): Headers {
  const h = new Headers({ ...SECURITY_HEADERS, ...headers });
  for (const c of cookies) h.append("set-cookie", c);
  return h;
}

function html(status: number, body: string, cookies: string[] = []): Response {
  return new Response(body, { status, headers: withCookies({ "content-type": "text/html; charset=utf-8" }, cookies) });
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: withCookies({ "content-type": "application/json" }, []) });
}

function asset(body: string, type: string): Response {
  return new Response(body, { status: 200, headers: { "content-type": type, "cache-control": "public, max-age=86400" } });
}

function redirect(location: string, cookies: string[] = [], status = 303): Response {
  return new Response(null, { status, headers: withCookies({ location }, cookies) });
}
