// Live scoring while you play. Squash: tap who won each point (the rally analysis uses them).
// Padel: tap who won each point, with tennis scoring. Golf: enter your strokes after each hole.
// Every point or hole is timed, so the heart-rate chart can zoom to each game, set or hole.
// Kept on this device until you finish, so a reload or a lost signal doesn't lose the match.

const LIVE_KEY = "live";
let live = null;

function loadLive() {
  try {
    return JSON.parse(prefs.get(LIVE_KEY) || "null");
  } catch {
    return null;
  }
}
function storeLive() {
  prefs.set(LIVE_KEY, live ? JSON.stringify(live) : null);
}

// ---------- scoring rules ----------

/** Squash, PAR to 11, two clear: games so far, the current game, and whether the match is over. */
function squashState(l) {
  const games = [[0, 0]];
  const won = [0, 0];
  const tagged = [];
  for (const p of l.points) {
    tagged.push({ g: games.length, w: p.w, at: p.at });
    const g = games[games.length - 1];
    g[p.w === "a" ? 0 : 1]++;
    const [a, b] = g;
    if ((a >= 11 || b >= 11) && Math.abs(a - b) >= 2) {
      won[a > b ? 0 : 1]++;
      games.push([0, 0]);
    }
  }
  const need = Math.ceil(l.bestOf / 2);
  return { done: games.slice(0, -1), current: games[games.length - 1], won, over: won[0] >= need || won[1] >= need, part: games.length, tagged };
}

/**
 * Padel: points 0-15-30-40 (advantage, or a golden point at 40-40), games to 6 two clear with a
 * tie-break at 6-6, best of three sets; the deciding set can be a super tie-break to 10.
 */
function padelState(l) {
  const sets = [];
  const won = [0, 0];
  let games = [0, 0];
  let pts = [0, 0];
  let tiebreak = false;
  const tagged = [];
  const superTb = () => l.superTb && won[0] === 1 && won[1] === 1;
  for (const p of l.points) {
    if (won[0] === 2 || won[1] === 2) break;
    tagged.push({ g: sets.length + 1, w: p.w, at: p.at });
    const i = p.w === "a" ? 0 : 1;
    pts[i]++;
    const [x, y] = [pts[i], pts[1 - i]];
    let gameWon = false;
    if (superTb() || tiebreak) gameWon = x >= (superTb() ? 10 : 7) && x - y >= 2;
    else gameWon = x >= 4 && (x - y >= 2 || (l.golden && y >= 3));
    if (!gameWon) continue;
    if (superTb()) {
      sets.push([pts[0], pts[1]]);
      won[i]++;
      pts = [0, 0];
      continue;
    }
    games[i]++;
    pts = [0, 0];
    const setWon = tiebreak || (games[i] >= 6 && games[i] - games[1 - i] >= 2);
    if (setWon) {
      sets.push(games);
      won[i]++;
      games = [0, 0];
      tiebreak = false;
    } else if (games[0] === 6 && games[1] === 6) {
      tiebreak = true;
    }
  }
  const over = won[0] === 2 || won[1] === 2;
  return { done: sets, games, pts, tiebreak: tiebreak || superTb(), superTb: superTb(), won, over, part: sets.length + 1, tagged };
}

function padelPoints(st, i) {
  if (st.tiebreak) return String(st.pts[i]);
  const [me, them] = [st.pts[i], st.pts[1 - i]];
  if (me >= 3 && them >= 3) return me > them ? "AD" : "40";
  return ["0", "15", "30", "40"][Math.min(me, 3)];
}

// ---------- page ----------

PAGES.live = (r) => {
  if (!EDIT) return notFoundView("Sign in to score a match.");
  live = live || loadLive();
  const sport = live ? live.sport || "squash" : SPORT[r.id] ? r.id : "squash";
  const sp = sportOf(sport);
  const who = live ? (sport === "golf" ? live.course || "Golf" : sport === "padel" ? `With ${live.partner || "partner"} vs ${live.opponents.join(" & ")}` : `vs ${live.opponent}`) : null;
  return {
    full: true,
    close: () => {
      location.hash = previousHash || "#/";
    },
    title: who || `${sp.label}: playing now`,
    subtitle: live ? `${sp.label} · live` : null,
    body: [live ? (sport === "golf" ? golfBoard() : rallyBoard(sport)) : liveSetup(sport)],
  };
};

function segmented(options, current, onPick, label) {
  const box = h("div", { class: "segmented", role: "group", "aria-label": label });
  const paint = (value) =>
    fill(
      box,
      options.map(([v, text]) =>
        h(
          "button",
          {
            class: "seg-btn",
            type: "button",
            "aria-pressed": String(v === value),
            onclick: () => {
              onPick(v);
              paint(v);
            },
          },
          v === value ? icon("check") : null,
          text,
        ),
      ),
    );
  paint(current);
  return box;
}

function liveSetup(sport) {
  const opts = { bestOf: 3, golden: true, superTb: false, holes: 18 };
  const input = (placeholder) => h("input", { type: "text", list: "people", autocomplete: "off", autocapitalize: "words", maxlength: "40", placeholder: placeholder || null });
  const opp = input();
  const partner = input();
  const opp2 = input();
  const course = h("input", { type: "text", autocomplete: "off", autocapitalize: "words", maxlength: "40" });
  const players = input("Optional");
  const fields =
    sport === "squash"
      ? [field("Opponent", opp), segmented([[3, "Best of 3"], [5, "Best of 5"]], 3, (v) => (opts.bestOf = v), "Match length")]
      : sport === "padel"
        ? [
            field("Your partner", partner),
            h("div", { class: "fields" }, field("Opponent", opp), field("Opponent", opp2)),
            segmented([[true, "Golden point"], [false, "Advantage"]], true, (v) => (opts.golden = v), "At 40-40"),
            segmented([[false, "Third set: full"], [true, "Super tie-break"]], false, (v) => (opts.superTb = v), "Deciding set"),
          ]
        : [field("Course", course), segmented([[18, "18 holes"], [9, "9 holes"]], 18, (v) => (opts.holes = v), "Holes"), field("Played with", players)];
  const start = () => {
    const base = { sport, startedAt: Date.now() };
    if (sport === "squash") {
      if (!opp.value.trim()) return snack("Who are you playing?");
      live = { ...base, opponent: opp.value.trim(), bestOf: opts.bestOf, points: [] };
    } else if (sport === "padel") {
      const opponents = [opp.value, opp2.value].map((x) => x.trim()).filter(Boolean);
      if (!opponents.length) return snack("Who are you playing against?");
      live = { ...base, partner: partner.value.trim(), opponents, golden: opts.golden, superTb: opts.superTb, points: [] };
    } else {
      live = { ...base, course: course.value.trim(), holes: opts.holes, players: players.value.trim(), done: [], strokes: 4 };
    }
    storeLive();
    render();
  };
  return h(
    "div",
    { class: "stack" },
    h("p", {
      class: "body-medium muted",
      text:
        sport === "golf"
          ? "Enter your strokes after each hole. Start your Fitbit workout too: each hole gets its own stretch of heart rate."
          : "Tap who won each point. Start your Fitbit workout too: every point is timed, so the heart rate lines up exactly.",
    }),
    fields,
    h("datalist", { id: "people" }, opponentsList().map((n) => h("option", { value: n }))),
    h("button", { class: "btn filled", type: "button", onclick: start }, icon("timer"), sport === "golf" ? "Tee off" : "Start match"),
  );
}

/** Squash and padel: two big buttons, the score above them. */
function rallyBoard(sport) {
  const st = sport === "padel" ? padelState(live) : squashState(live);
  const me = S.name || "You";
  const them = sport === "padel" ? live.opponents.join(" & ") : live.opponent;
  const point = (w) => {
    if (st.over) return;
    live.points.push({ w, at: Date.now() });
    storeLive();
    render();
  };
  const shown = sport === "padel" ? [padelPoints(st, 0), padelPoints(st, 1)] : st.current;
  const big = (w, label, score) =>
    h(
      "button",
      { class: `live-btn${w === "a" ? " mine" : ""}`, type: "button", disabled: st.over, onclick: () => point(w), "aria-label": `Point to ${label}` },
      h("span", { class: "live-score num", text: String(score) }),
      h("span", { class: "title-medium", text: label }),
    );
  const partWord = sport === "padel" ? "Set" : "Game";
  const status = st.over
    ? "Match over"
    : sport === "padel"
      ? `${st.superTb ? "Super tie-break" : `Set ${st.part}`}${st.tiebreak && !st.superTb ? " · tie-break" : ""}${st.superTb ? "" : ` · games ${st.games[0]}–${st.games[1]}`}`
      : `Game ${st.part}`;
  return h(
    "div",
    { class: "stack" },
    h(
      "div",
      { class: "row", style: "justify-content:space-between" },
      h("span", { class: "title-medium", text: status }),
      h("span", { class: "title-medium num", text: `${sport === "padel" ? "Sets" : "Games"} ${st.won[0]}–${st.won[1]}` }),
    ),
    h(
      "div",
      { class: "score-chips" },
      st.done.map(([a, b], i) => h("span", { class: `score-chip${a > b ? " won" : ""}`, title: `${partWord} ${i + 1}`, text: `${a}–${b}` })),
    ),
    h("div", { class: "live-grid" }, big("a", sport === "padel" ? `${me}${live.partner ? ` & ${live.partner}` : ""}` : me, shown[0]), big("b", them, shown[1])),
    liveActions(live.points.length === 0, () => {
      live.points.pop();
      storeLive();
      render();
    }),
  );
}

/** Golf: the hole you're on, a stepper for its strokes, and the card so far. */
function golfBoard() {
  const holeNo = live.done.length + 1;
  const total = live.done.reduce((a, d) => a + d.strokes, 0);
  const over = holeNo > live.holes;
  const setStrokes = (v) => {
    live.strokes = Math.max(1, Math.min(20, v));
    storeLive();
    render();
  };
  return h(
    "div",
    { class: "stack" },
    h(
      "div",
      { class: "row", style: "justify-content:space-between" },
      h("span", { class: "title-medium", text: over ? "Round complete" : `Hole ${holeNo} of ${live.holes}` }),
      h("span", { class: "title-medium num", text: `Total ${total}` }),
    ),
    h(
      "div",
      { class: "score-chips" },
      live.done.map((d, i) => h("span", { class: "score-chip", title: `Hole ${i + 1}`, text: `${i + 1}: ${d.strokes}` })),
    ),
    over
      ? null
      : h(
          "div",
          { class: "card tonal golf-stepper" },
          h("button", { class: "icon-btn tonal big-step", type: "button", "aria-label": "One stroke fewer", onclick: () => setStrokes(live.strokes - 1) }, icon("remove")),
          h("div", { class: "live-score num", text: String(live.strokes) }),
          h("button", { class: "icon-btn tonal big-step", type: "button", "aria-label": "One stroke more", onclick: () => setStrokes(live.strokes + 1) }, icon("add")),
        ),
    over
      ? null
      : h(
          "button",
          {
            class: "btn filled",
            type: "button",
            style: "height:56px",
            onclick: () => {
              live.done.push({ strokes: live.strokes, at: Date.now() });
              live.strokes = 4;
              storeLive();
              render();
            },
          },
          icon("check"),
          `Hole ${holeNo} done`,
        ),
    liveActions(live.done.length === 0, () => {
      const last = live.done.pop();
      if (last) live.strokes = last.strokes;
      storeLive();
      render();
    }),
  );
}

function liveActions(nothingYet, undo) {
  return h(
    "div",
    { class: "row wrap" },
    h("button", { class: "btn outlined", type: "button", disabled: nothingYet, onclick: undo }, icon("refresh"), "Undo"),
    h("span", { class: "spacer" }),
    h(
      "button",
      {
        class: "btn text danger",
        type: "button",
        onclick: async () => {
          if (!(await confirmDialog({ title: "Abandon this match?", text: "Everything scored so far is thrown away.", confirm: "Abandon", danger: true }))) return;
          live = null;
          storeLive();
          render();
        },
      },
      "Abandon",
    ),
    h("button", { class: "btn filled", type: "button", onclick: finishLive }, icon("check"), "Finish"),
  );
}

function livePayload() {
  const sport = live.sport || "squash";
  const base = { sport, startedAt: live.startedAt, endedAt: Math.max(Date.now(), live.startedAt + 5 * 60_000), utcOffsetMinutes: -new Date().getTimezoneOffset() };
  if (sport === "squash") {
    if (!live.points.length) return "Score a point first.";
    return { ...base, opponents: [live.opponent], points: squashState(live).tagged };
  }
  if (sport === "padel") {
    if (!live.points.length) return "Score a point first.";
    const st = padelState(live);
    // A set still in progress counts as it stands, unless it's level.
    const current = st.superTb ? st.pts : st.games;
    const scores = st.over || current[0] === current[1] ? st.done : [...st.done, current];
    if (!scores.length) return "Finish at least one set, or get ahead in this one, before saving.";
    return { ...base, partner: live.partner, opponents: live.opponents, scores, points: st.tagged };
  }
  if (!live.done.length) return "Finish at least one hole first.";
  const perHole = Array.from({ length: live.holes }, (_, i) => (live.done[i] ? live.done[i].strokes : null));
  return {
    ...base,
    opponents: live.players ? live.players.split(",").map((x) => x.trim()).filter(Boolean) : [],
    scores: [],
    golf: {
      course: live.course,
      holes: live.holes,
      strokes: live.done.reduce((a, d) => a + d.strokes, 0),
      perHole,
      holeEnds: live.done.map((d) => d.at),
    },
  };
}

async function finishLive() {
  const payload = livePayload();
  if (typeof payload === "string") return snack(payload);
  const res = await api("/api/matches", "POST", payload);
  if (!res.ok) return snack(res.message, { long: true });
  live = null;
  storeLive();
  S = res.state;
  location.replace(href("match", res.id));
  snack("Saved. Add how it felt below.");
  if (S.google && S.google.connected) syncNow({ quiet: true });
}
