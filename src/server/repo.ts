// What the hosted app keeps in storage. Heart rate is split into one value per day, so nothing
// grows without bound as the season goes on.
import type { Dataset } from "../analysis/dataset.ts";
import { DEFAULT_MODEL, type TokenCounts } from "../ai/openai.ts";
import { InputError, type JournalEntry, type Note } from "../journal/entries.ts";
import type { WalkEntry } from "../journal/walks.ts";
import type { HrSample, WearableData } from "../model.ts";
import type { LeagueState } from "../sources/club-squash-league.ts";
import type { StoredToken } from "../sources/google-health/oauth.ts";
import type { ActivityData } from "../sync/activity-sync.ts";
import type { Kv } from "./kv.ts";

/** The owner's journal (the public demo) keeps the original keys; every other account gets its own prefix. */
export const OWNER_PREFIX = "pj:";
export const userPrefix = (sub: string) => `pj:u:${sub}:`;
const USERS_KEY = "pj:users";

function keys(p: string) {
  return {
    token: `${p}token`,
    scores: `${p}scores`,
    wearable: `${p}wearable`,
    dataset: `${p}dataset`,
    me: `${p}me`,
    sync: `${p}sync`,
    hr: (day: string) => `${p}hr:${day}`,
    journal: `${p}journal`,
    notes: `${p}notes`,
    settings: `${p}settings`,
    aiUsage: `${p}ai:usage`,
    aiInsights: `${p}ai:insights`,
    activity: `${p}activity`,
    steps: (date: string) => `${p}steps:${date}`,
    walks: `${p}walks`,
  };
}

/** Someone who signed in with Google. */
export interface Account {
  sub: string;
  email: string;
  name: string | null;
  createdAt: number;
}

/** Everyone who has signed in, by Google account id. */
export function accounts(kv: Kv) {
  const all = async (): Promise<Record<string, Account>> => {
    const v = await kv.get(USERS_KEY);
    return v ? (JSON.parse(v) as Record<string, Account>) : {};
  };
  return {
    all,
    /** Records a sign-in; returns true the first time this account is seen. */
    async remember(a: Omit<Account, "createdAt">, now: number): Promise<boolean> {
      const list = await all();
      const isNew = !list[a.sub];
      list[a.sub] = { ...a, createdAt: list[a.sub]?.createdAt ?? now };
      await kv.set({ [USERS_KEY]: JSON.stringify(list) });
      return isNew;
    },
  };
}

export interface Settings {
  /** Your name as the app shows it. */
  name: string | null;
  /** Overrides the highest heart rate seen in your matches. */
  hrMax: number | null;
  aiModel: string;
  /** Your goal: no sit longer than this many minutes. */
  sitGoalMin: number;
}

export const DEFAULT_SETTINGS: Settings = { name: null, hrMax: null, aiModel: DEFAULT_MODEL, sitGoalMin: 60 };

/** Applies the fields present in `body` to `current`; throws InputError on bad values. */
export function parseSettings(body: unknown, current: Settings, models: string[]): Settings {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const next = { ...current };
  if ("name" in b) {
    next.name = typeof b.name === "string" ? b.name.replace(/\s+/g, " ").trim().slice(0, 40) || null : null;
  }
  if ("hrMax" in b) {
    if (b.hrMax === null || b.hrMax === "") next.hrMax = null;
    else {
      const v = Number(b.hrMax);
      if (!Number.isInteger(v) || v < 120 || v > 230) throw new InputError("Max heart rate should be a whole number from 120 to 230.");
      next.hrMax = v;
    }
  }
  if ("aiModel" in b) {
    if (typeof b.aiModel !== "string" || !models.includes(b.aiModel)) throw new InputError("Pick one of the listed AI models.");
    next.aiModel = b.aiModel;
  }
  if ("sitGoalMin" in b) {
    const v = Number(b.sitGoalMin);
    if (!Number.isInteger(v) || v < 15 || v > 240) throw new InputError("The sitting goal should be a whole number of minutes from 15 to 240.");
    next.sitGoalMin = v;
  }
  return next;
}

/** AI spending in one calendar month (UTC). */
export interface AiUsage extends TokenCounts {
  requests: number;
  costUsd: number;
}

export interface SavedInsight {
  text: string;
  at: number;
  model: string;
  /** Of the model and the data sent: the same hash means asking again would give nothing new. */
  hash: string;
  costUsd: number;
  complete: boolean;
}

export interface SyncStatus {
  at: number;
  ok: boolean;
  message: string;
  /** Workouts still waiting to download; the next sync carries on. */
  pending: number;
  /** Which player the watch workouts point to, when you haven't said yet. */
  guess?: string | null;
}

type WearableMeta = Omit<WearableData, "heartRate"> & { hrDays: string[] };

export function repo(kv: Kv, prefix = OWNER_PREFIX) {
  const KEY = keys(prefix);
  const read = async <T>(key: string): Promise<T | null> => {
    const v = await kv.get(key);
    return v === null ? null : (JSON.parse(v) as T);
  };
  const write = (key: string, value: unknown) => kv.set({ [key]: JSON.stringify(value) });

  return {
    token: () => read<StoredToken>(KEY.token),
    saveToken: (t: StoredToken) => write(KEY.token, t),
    scores: () => read<LeagueState>(KEY.scores),
    saveScores: (s: LeagueState) => write(KEY.scores, s),
    dataset: () => read<Dataset>(KEY.dataset),
    saveDataset: (d: Dataset) => write(KEY.dataset, d),
    me: async () => (await kv.get(KEY.me)) || null,
    saveMe: (name: string) => kv.set({ [KEY.me]: name }),
    syncStatus: () => read<SyncStatus>(KEY.sync),
    saveSyncStatus: (s: SyncStatus) => write(KEY.sync, s),
    journal: async () => (await read<JournalEntry[]>(KEY.journal)) ?? [],
    saveJournal: (list: JournalEntry[]) => write(KEY.journal, list),
    notes: async () => (await read<Record<string, Note>>(KEY.notes)) ?? {},
    saveNotes: (notes: Record<string, Note>) => write(KEY.notes, notes),
    settings: async (): Promise<Settings> => ({ ...DEFAULT_SETTINGS, ...(await read<Partial<Settings>>(KEY.settings)) }),
    saveSettings: (s: Settings) => write(KEY.settings, s),
    /** Keyed by month, e.g. "2026-10". */
    aiUsage: async () => (await read<Record<string, AiUsage>>(KEY.aiUsage)) ?? {},
    saveAiUsage: (u: Record<string, AiUsage>) => write(KEY.aiUsage, u),
    /** Keyed by what was asked about, e.g. "match:<id>" or "overview:squash". */
    aiInsights: async () => (await read<Record<string, SavedInsight>>(KEY.aiInsights)) ?? {},
    saveAiInsights: (i: Record<string, SavedInsight>) => write(KEY.aiInsights, i),
    /** What you've told the journal about your walks and runs, by id. */
    walkEntries: async () => (await read<Record<string, WalkEntry>>(KEY.walks)) ?? {},
    saveWalkEntries: (e: Record<string, WalkEntry>) => write(KEY.walks, e),
    activity: () => read<ActivityData>(KEY.activity),

    /** Saves everyday activity, plus the steps per minute of the days fetched (one value per day). */
    async saveActivity(a: ActivityData, stepMinutes: Record<string, [number, number][]> = {}): Promise<void> {
      const entries: Record<string, string> = { [KEY.activity]: JSON.stringify(a) };
      for (const [date, minutes] of Object.entries(stepMinutes)) entries[KEY.steps(date)] = JSON.stringify(minutes);
      await kv.set(entries);
    },

    /** Steps per minute ([start of minute, steps]) for these local dates. */
    async stepMinutes(dates: string[]): Promise<Record<string, [number, number][]>> {
      const days = await kv.mget(dates.map(KEY.steps));
      return Object.fromEntries(dates.flatMap((d, i) => (days[i] ? [[d, JSON.parse(days[i]!) as [number, number][]]] : [])));
    },

    async wearable(): Promise<WearableData | null> {
      const meta = await read<WearableMeta>(KEY.wearable);
      if (!meta) return null;
      const heartRate: HrSample[] = [];
      for (const day of await kv.mget(meta.hrDays.map(KEY.hr))) {
        if (day) for (const [t, bpm] of JSON.parse(day) as [number, number][]) heartRate.push({ t, bpm });
      }
      heartRate.sort((a, b) => a.t - b.t);
      // Steps from older versions are dropped, so the next save removes them from storage.
      const { hrDays: _days, steps: _steps, ...rest } = meta as WearableMeta & { steps?: unknown };
      return { ...rest, heartRate };
    },

    /** Saves wearable data; of the heart rate, only `changedDays` are rewritten (all if omitted). */
    async saveWearable(data: WearableData, changedDays?: string[]): Promise<void> {
      const byDay = new Map<string, [number, number][]>();
      for (const s of data.heartRate) {
        const day = new Date(s.t).toISOString().slice(0, 10);
        let list = byDay.get(day);
        if (!list) byDay.set(day, (list = []));
        list.push([s.t, s.bpm]);
      }
      const { heartRate: _hr, ...rest } = data;
      const entries: Record<string, string> = {
        [KEY.wearable]: JSON.stringify({ ...rest, hrDays: [...byDay.keys()].sort() }),
      };
      for (const day of changedDays ?? [...byDay.keys()]) {
        const samples = byDay.get(day);
        if (samples) entries[KEY.hr(day)] = JSON.stringify(samples);
      }
      await kv.set(entries);
    },
  };
}

export type Repo = ReturnType<typeof repo>;
