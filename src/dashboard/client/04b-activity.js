// Activity: sitting and steps over the last month, walks and runs with what's improving, one walk
// in detail, and the form to add or change one. Walks the tracker spotted wait for you to say
// what they were: a workout counts towards stamina, everyday walking (shops, errands) doesn't.

/** Quick picks for everyday walking; places you've used before are added after these. */
const PLACES = ["Mall", "Shopping", "Errands", "Commute", "At work"];

PAGES.activity = () => {
  const a = activity();
  const walks = allWalks();
  const shown = walks.filter((w) => w.tag !== "hidden");
  const review = shown.filter((w) => w.tag === "review");
  const hidden = walks.filter((w) => w.tag === "hidden");
  return {
    title: "Activity",
    actions: [syncButton()],
    fab: { href: href("addwalk", "walk"), label: "Add walk", icon: "add" },
    body:
      !a && !walks.length
        ? [emptyActivity()]
        : [
            review.length ? reviewSection(review) : null,
            everydaySection(a),
            walksSection(shown),
            historySection(shown),
            hidden.length
              ? h("section", { class: "section" }, panel("Hidden", `${hidden.length} the tracker got wrong. Open one to bring it back.`, h("div", { class: "list-card" }, hidden.map(walkItem))))
              : null,
          ],
  };
};

function emptyActivity() {
  const connected = S.google && S.google.connected;
  return h(
    "div",
    { class: "card empty" },
    icon("directions_walk"),
    h("p", { class: "title-medium", text: "No activity yet" }),
    h("p", {
      class: "body-medium",
      text: !EDIT ? "Nothing synced yet." : connected ? "Sync to pull your steps, sitting time, walks and runs from your Fitbit." : "Connect Google Health in Settings, then sync.",
    }),
    EDIT && connected ? h("button", { class: "btn filled", type: "button", disabled: syncing, onclick: () => syncNow() }, icon("sync"), "Sync now") : null,
  );
}

// ---------- walks to sort ----------
function reviewSection(review) {
  return h(
    "section",
    {},
    h("h2", { class: "title-small muted list-group", text: `To sort · ${review.length}` }),
    h("p", { class: "body-small muted", style: "margin:-4px 4px 10px", text: "Your Fitbit spotted these by itself. Workouts count towards your stamina; everyday walking only towards your steps." }),
    h("div", { class: "stack", style: "gap:12px" }, review.map(reviewCard)),
  );
}

function looksLike(w) {
  return w.suggestion === "workout"
    ? "Looks like a workout: steady and brisk."
    : w.suggestion === "everyday"
      ? "Looks like everyday walking: slow, with stops."
      : "Hard to tell from the pace alone.";
}

function reviewCard(w) {
  const k = KIND[w.kind];
  const actions = h("div", { style: "margin-top:12px" });
  const paint = (picking) =>
    fill(actions, picking ? placePicker(w, () => paint(false)) : h("div", { class: "row wrap" }, tagButtons(w, () => paint(true))));
  paint(false);
  return h(
    "div",
    { class: "card" },
    h(
      "a",
      { class: "review-head", href: href("walk", w.id) },
      h("span", { class: "li-lead" }, icon(k.icon)),
      h(
        "div",
        { class: "li-body" },
        h("div", { class: "title-medium", text: `${k.label}${w.distanceKm != null ? ` · ${km(w.distanceKm)} km` : ""}` }),
        h("div", { class: "body-small muted", text: `${relDay(w.startedAt)} · ${dfTime.format(w.startedAt)} · ${duration(w.minutes)}` }),
      ),
      icon("arrow_forward"),
    ),
    h("div", { class: "metric-row", style: "margin-top:10px" }, walkMetrics(w)),
    h("p", { class: "body-medium", style: "margin-top:8px", text: looksLike(w) }),
    EDIT ? actions : null,
  );
}

function tagButtons(w, onEveryday) {
  const pick = (tag) => (w.suggestion === tag ? "filled" : "outlined");
  return [
    h("button", { class: `btn ${pick("workout")} small`, type: "button", onclick: () => tagWalk(w, "workout") }, icon("bolt"), "Workout"),
    h("button", { class: `btn ${pick("everyday")} small`, type: "button", onclick: onEveryday }, icon("storefront"), "Everyday"),
    h("button", { class: "btn text small", type: "button", onclick: () => tagWalk(w, "hidden") }, `Not a ${w.kind}`),
  ];
}

/** Where the everyday walking was: a quick pick, a place used before, or one typed in. */
function placePicker(w, onBack) {
  const used = allWalks().map((x) => x.label).filter(Boolean);
  const places = [...new Set([...PLACES, ...used])];
  const input = h("input", { type: "text", maxlength: "30", placeholder: "Somewhere else", "aria-label": "Where you were", autocapitalize: "words" });
  return h(
    "div",
    { class: "stack", style: "gap:10px" },
    h("span", { class: "title-small", text: "Where were you?" }),
    h("div", { class: "row wrap" }, places.map((p) => h("button", { class: `chip${w.label === p ? " selected" : ""}`, type: "button", text: p, onclick: () => tagWalk(w, "everyday", p) }))),
    h(
      "div",
      { class: "row" },
      h("div", { class: "field", style: "flex:1" }, input),
      h("button", { class: "btn tonal", type: "button", text: "Save", onclick: () => tagWalk(w, "everyday", input.value.trim() || null) }),
    ),
    h("div", { class: "row" }, h("button", { class: "btn text small", type: "button", text: "Back", onclick: onBack }), h("button", { class: "btn text small", type: "button", text: "Skip the place", onclick: () => tagWalk(w, "everyday", null) })),
  );
}

/** Says what a walk was, with Undo on the snackbar. */
async function tagWalk(w, tag, label = null) {
  const entry = S.walkEntries[w.id];
  const before = { tag: entry ? entry.tag : null, label: entry ? entry.label : null };
  const res = await api("/api/walks", "POST", { id: w.id, tag, label });
  if (!res.ok) {
    snack(res.message);
    return;
  }
  S = res.state;
  render();
  const said =
    tag === "workout"
      ? "Counted as a workout."
      : tag === "everyday"
        ? `Everyday walking${label ? ` (${label})` : ""}: counts for steps, not stamina.`
        : `Hidden: that ${w.kind} won't count anywhere.`;
  snack(said, {
    action: "Undo",
    onAction: async () => {
      const back = await api("/api/walks", "POST", { id: w.id, ...before });
      if (back.ok) {
        S = back.state;
        render();
      }
    },
  });
}

function walkMetrics(w) {
  return [
    h("span", { class: "metric" }, icon("timer"), duration(w.minutes)),
    w.steps != null ? h("span", { class: "metric steps" }, icon("steps"), `${int(w.steps)} steps`) : null,
    w.paceSecPerKm != null ? h("span", { class: "metric" }, icon("speed"), `${paceText(w.paceSecPerKm)} /km`) : null,
    w.hr ? h("span", { class: "metric hr" }, icon("favorite", "fill"), `${Math.round(w.hr.avg)} bpm`) : null,
  ];
}

// ---------- every day: sitting and steps ----------
function everydaySection(a) {
  if (!a || !a.days.length) return null;
  // Up to 30 days, from the first day there's data (a week at least, so the bars keep their shape).
  const month = lastDays(30).filter((d) => d >= a.days[0].date);
  const dates = month.length >= 7 ? month : lastDays(7);
  const hasSits = a.days.some((d) => d.sits.length);
  const hasSteps = a.days.some((d) => d.steps != null);
  if (!hasSits && !hasSteps) return null;
  return h(
    "section",
    { class: "section", style: "margin-top:8px" },
    h("h2", { class: "title-large section-title", text: "Every day" }),
    h("div", { class: "grid" }, hasSits ? sitMonthCard(a, dates) : null, hasSteps ? stepsMonthCard(dates) : null),
  );
}

function sitMonthCard(a, dates) {
  const days = dates.map(dayByDate).filter((d) => d && d.sits.length);
  const done = days.filter((d) => d.date !== dayKey(Date.now()));
  const met = done.filter((d) => d.longSits === 0).length;
  const longest = days.reduce((best, d) => (d.longestSit > (best ? best.longestSit : -1) ? d : best), null);
  const streak = sitStreak();
  return h(
    "div",
    { class: "card wide" },
    cardHead(`Sitting, last ${dates.length} days`, "chair"),
    h(
      "div",
      { class: "stats four" },
      stat("A day", done.length ? duration(mean(done.map((d) => d.sitMinutes))) : "–", null, done.length ? `over ${done.length} full day${done.length === 1 ? "" : "s"}` : null),
      stat("Longest sit", longest ? duration(longest.longestSit) : "–", null, longest ? dfDay.format(atNoon(longest.date)) : null),
      stat("Goal met", done.length ? `${met}/${done.length}` : "–", null, `days with no sit over ${a.sitGoalMin} min`),
      stat("Streak", String(streak.days), streak.days === 1 ? "day" : "days", streak.brokenToday ? "broken today" : "in a row"),
    ),
    h("div", { style: "margin-top:16px" }, chartBox(sittingBars(dates, { height: 120, barMax: 10 }))),
    h(
      "p",
      { class: "body-small muted", style: "margin-top:8px" },
      `Hours sitting still each day, sleep left out. Goal: no sit longer than ${a.sitGoalMin} minutes. `,
      EDIT ? h("a", { href: href("settings"), text: "Change it" }) : null,
    ),
  );
}

function stepsMonthCard(dates) {
  const days = dates.map(dayByDate).filter((d) => d && d.steps != null);
  const done = days.filter((d) => d.date !== dayKey(Date.now()));
  const best = days.reduce((top, d) => (d.steps > (top ? top.steps : -1) ? d : top), null);
  const total = days.reduce((a, d) => a + d.steps, 0);
  const inWorkouts = days.reduce((a, d) => a + d.workoutSteps, 0);
  return h(
    "div",
    { class: "card wide" },
    cardHead(`Steps, last ${dates.length} days`, "steps"),
    h(
      "div",
      { class: "stats four" },
      stat("A day", done.length ? int(mean(done.map((d) => d.steps))) : "–", null, done.length ? `over ${done.length} full day${done.length === 1 ? "" : "s"}` : null),
      stat("Best day", best ? int(best.steps) : "–", null, best ? dfDay.format(atNoon(best.date)) : null),
      stat("In workouts", total ? pct(inWorkouts / total) : "–", null, `${int(inWorkouts)} of ${int(total)}`),
      stat("Total", int(total), null, `${days.length} day${days.length === 1 ? "" : "s"}`),
    ),
    h("div", { style: "margin-top:16px" }, chartBox(stepBars(dates, { height: 120, barMax: 10 }))),
    legend([
      ["swatch", "color-mix(in srgb, var(--c-blue) 40%, transparent)", "All day"],
      ["swatch", "var(--c-win-fill)", "In workouts"],
      ["line", "var(--md-on-surface-variant)", "Your average"],
    ]),
    stepSourceNote(),
  );
}

/** Who counted the steps; another counter (a phone) is named but never added on top. */
function stepSourceNote() {
  const src = activity() && activity().stepSources;
  if (!src || !src.used.length) return null;
  const also = src.ignored.length ? ` ${src.ignored.join(", ")} counted them too; that's left out, so nothing is counted twice.` : "";
  return h("p", { class: "body-small muted", style: "margin-top:8px", text: `Steps counted by ${src.used.join(", ")}.${also}` });
}

// ---------- walks and runs: what's improving ----------
function walksSection(shown) {
  const kinds = ["walk", "run"].filter((k) => workouts(k).length);
  const saved = prefs.get("kind");
  const kind = kinds.includes(saved) ? saved : kinds[0];
  const head = h("h2", { class: "title-large section-title", text: "Walks and runs" });
  if (!kind) {
    return h(
      "section",
      { class: "section" },
      head,
      h(
        "div",
        { class: "card" },
        h("p", {
          class: "body-medium muted",
          text: shown.length
            ? "Call a walk or run a workout and your stamina shows here: distance each week, pace, and how many heartbeats each km costs you."
            : "Walks and runs your Fitbit records appear here. Add one it missed with the button below.",
        }),
      ),
    );
  }
  const list = workouts(kind);
  return h(
    "section",
    { class: "section" },
    head,
    kinds.length > 1
      ? h(
          "div",
          { class: "chips", role: "toolbar", "aria-label": "Walks or runs" },
          kinds.map((k) =>
            h(
              "button",
              {
                class: "chip",
                type: "button",
                "aria-pressed": String(k === kind),
                onclick: () => {
                  prefs.set("kind", k);
                  render();
                },
              },
              icon(k === kind ? "check" : KIND[k].icon),
              KIND[k].plural,
              h("span", { class: "count", text: String(workouts(k).length) }),
            ),
          ),
        )
      : null,
    h("div", { class: "grid", style: "margin-top:12px" }, weekCard(kind, list), weeklyDistanceCard(kind, list), paceCard(kind, list), effortKmCard(kind, list), bestsCard(kind, list), kind === "run" ? vo2Card(list) : null),
  );
}

const sumOf = (list, pick) => list.reduce((a, w) => a + (pick(w) || 0), 0);

function weekCard(kind, list) {
  const now = Date.now();
  const span = (from, to) => list.filter((w) => w.startedAt >= now - from * DAY_MS && w.startedAt < now - to * DAY_MS);
  const week = span(7, 0);
  const before = span(14, 7);
  const vs = (cur, prev) => {
    if (!prev) return cur ? "none the week before" : null;
    const d = (cur - prev) / prev;
    return Math.abs(d) < 0.03 ? "same as the week before" : `${d > 0 ? "up" : "down"} ${Math.abs(Math.round(d * 100))}% on the week before`;
  };
  const dist = sumOf(week, (w) => w.distanceKm);
  const mins = sumOf(week, (w) => w.minutes);
  return h(
    "div",
    { class: "card wide" },
    cardHead(`${KIND[kind].plural}, last 7 days`, KIND[kind].icon),
    h(
      "div",
      { class: "stats four" },
      stat("Distance", km(dist), "km", vs(dist, sumOf(before, (w) => w.distanceKm)), "route"),
      stat("Time", duration(mins), null, vs(mins, sumOf(before, (w) => w.minutes)), "timer"),
      stat("Workouts", String(week.length), null, vs(week.length, before.length), KIND[kind].icon),
      stat("Steps", int(sumOf(week, (w) => w.steps)), null, null, "steps"),
    ),
  );
}

function weeklyDistanceCard(kind, list) {
  const now = Date.now();
  // Eight blocks of 7 days; the last one ends now.
  const all = Array.from({ length: 8 }, (_, i) => {
    const from = now - (8 - i) * 7 * DAY_MS;
    return { from, ws: list.filter((w) => w.startedAt >= from && w.startedAt < from + 7 * DAY_MS) };
  });
  // From the first week with a workout, but at least four bars.
  const first = all.findIndex((wk) => wk.ws.length > 0);
  const weeks = all.slice(Math.min(Math.max(0, first), 4));
  const vals = weeks.map((wk) => sumOf(wk.ws, (w) => w.distanceKm));
  const past = vals.slice(0, -1).filter((v) => v > 0);
  return h(
    "div",
    { class: "card half" },
    cardHead("Distance each week", "route"),
    chartBox(
      barsChart(
        weeks.map((wk, i) => ({
          v: vals[i] || null,
          x: i === weeks.length - 1 ? "Now" : dfDate.format(wk.from + DAY_MS),
          strong: i === weeks.length - 1,
          color: i === weeks.length - 1 ? "var(--c-win-fill)" : "color-mix(in srgb, var(--c-win-fill) 65%, transparent)",
          label: `${km(vals[i])} km in ${wk.ws.length} ${wk.ws.length === 1 ? KIND[kind].label.toLowerCase() : KIND[kind].plural.toLowerCase()}`,
          tip: () => [
            { head: i === weeks.length - 1 ? "Last 7 days" : `Week from ${dfDate.format(wk.from + DAY_MS)}` },
            { value: `${km(vals[i])} km`, label: `${wk.ws.length} ${wk.ws.length === 1 ? "workout" : "workouts"}`, key: "var(--c-win-fill)" },
            { value: duration(sumOf(wk.ws, (w) => w.minutes)), label: "moving" },
          ],
        })),
        { aria: `Distance each week, ${KIND[kind].plural.toLowerCase()}`, avg: past.length ? mean(past) : null, height: 120, min: 1 },
      ),
    ),
    h("p", { class: "body-small muted", style: "margin-top:8px", text: "Workouts only. Building this up slowly, about 10% a week, is the safe way to more stamina." }),
  );
}

/** One point per workout, oldest to newest, for the trend charts. */
function walkPoints(list, pick, describe) {
  return [...list]
    .reverse()
    .filter((w) => pick(w) != null)
    .slice(-30)
    .map((w) => ({
      t: w.startedAt,
      v: pick(w),
      label: `${dfDate.format(w.startedAt)}: ${describe(w)}`,
      tip: () => [{ head: `${dfDay.format(w.startedAt)} · ${walkTitle(w)}` }, { value: describe(w), label: `${km(w.distanceKm)} km in ${duration(w.minutes)}` }],
      onClick: () => go("walk", w.id),
    }));
}

const walkLegend = () => [
  ["dot", "var(--c-blue)", "Each workout"],
  ["line", "var(--md-on-surface-variant)", "Average"],
];

function paceCard(kind, list) {
  const noun = KIND[kind].label.toLowerCase();
  return trendCard(
    "Pace",
    "speed",
    walkPoints(list, (w) => (w.paceSecPerKm != null && w.distanceKm >= 0.5 ? w.paceSecPerKm / 60 : null), (w) => `${paceText(w.paceSecPerKm)} /km`),
    {
      label: "Your pace",
      fmt: (v) => `${paceText(v * 60)} /km`,
      axis: (v) => paceText(v * 60),
      lowerIsBetter: true,
      good: "You're getting quicker.",
      bad: "You've slowed down a little.",
      color: "var(--c-blue)",
      noun,
      nouns: KIND[kind].plural.toLowerCase(),
      legend: walkLegend(),
      empty: "Pace needs a distance: your Fitbit measures it, or add it when you edit.",
      note: "Minutes per km while moving. Lower is faster.",
    },
  );
}

function effortKmCard(kind, list) {
  const noun = KIND[kind].label.toLowerCase();
  return trendCard(
    "Effort per km",
    "favorite",
    walkPoints(list, (w) => w.beatsPerKm, (w) => `${int(w.beatsPerKm)} beats per km`),
    {
      label: "Effort per km",
      fmt: (v) => int(v),
      lowerIsBetter: true,
      good: "Each km costs your heart less: your stamina is improving.",
      bad: "Each km is costing your heart more than before.",
      color: "var(--c-hr)",
      noun,
      nouns: KIND[kind].plural.toLowerCase(),
      legend: walkLegend(),
      empty: "Needs heart rate and a distance.",
      note: "Heartbeats above your resting rate for each km. As stamina improves, the same distance takes fewer; walking faster raises it a little.",
    },
  );
}

function bestsCard(kind, list) {
  const top = (pick, better) => list.filter((w) => pick(w) != null).reduce((a, w) => (!a || better(pick(w), pick(a)) ? w : a), null);
  const far = top((w) => w.distanceKm, (x, y) => x > y);
  const long = top((w) => w.minutes, (x, y) => x > y);
  const quick = top((w) => (w.distanceKm >= 1 ? w.paceSecPerKm : null), (x, y) => x < y);
  const steps = top((w) => w.steps, (x, y) => x > y);
  const row = (label, w, value) =>
    w ? h("a", { class: "bar-item best", href: href("walk", w.id) }, h("span", { class: "title-small", text: label }), h("span", { class: "body-small muted num", text: `${value} · ${dfDate.format(w.startedAt)}` })) : null;
  return h(
    "div",
    { class: "card half" },
    cardHead("Your bests", "emoji_events"),
    h(
      "div",
      { class: "bar-list" },
      row("Furthest", far, far && `${km(far.distanceKm)} km`),
      row("Longest", long, long && duration(long.minutes)),
      row("Quickest pace", quick, quick && `${paceText(quick.paceSecPerKm)} /km`),
      row("Most steps", steps, steps && int(steps.steps)),
    ),
  );
}

function vo2Card(list) {
  const points = walkPoints(list, (w) => w.vo2max, (w) => `VO₂ max ${one(w.vo2max)}`);
  if (!points.length) return null;
  return trendCard("VO₂ max", "monitor_heart", points, {
    label: "VO₂ max",
    fmt: (v) => one(v),
    lowerIsBetter: false,
    good: "Your aerobic fitness is going up.",
    bad: "It's dipped a little; rest and steady runs bring it back.",
    color: "var(--c-win)",
    noun: "run",
    nouns: "runs",
    legend: walkLegend(),
    note: "Your Fitbit's estimate of aerobic fitness from your runs. Higher is fitter.",
  });
}

// ---------- every walk and run ----------
function historySection(shown) {
  if (!shown.length) return null;
  const groups = [];
  for (const w of shown) {
    const label = dfMonth.format(w.startedAt);
    const last = groups[groups.length - 1];
    if (last && last[0] === label) last[1].push(w);
    else groups.push([label, [w]]);
  }
  return h(
    "section",
    { class: "section" },
    h("h2", { class: "title-large section-title", text: "Every walk and run" }),
    groups.map(([label, items]) => [h("h2", { class: "title-small muted list-group", text: `${label} · ${items.length}` }), h("div", { class: "list-card" }, items.map(walkItem))]),
  );
}

function walkItem(w) {
  const sub = [relDay(w.startedAt), dfTime.format(w.startedAt), w.steps != null ? `${int(w.steps)} steps` : null].filter(Boolean).join(" · ");
  return h(
    "a",
    { class: "list-item", href: href("walk", w.id) },
    h("span", { class: `li-lead${w.tag === "workout" ? " win" : ""}` }, icon(KIND[w.kind].icon)),
    h(
      "div",
      { class: "li-body" },
      h("div", { class: "li-head", text: `${walkTitle(w)}${w.distanceKm != null ? ` · ${km(w.distanceKm)} km` : ""}` }),
      h(
        "div",
        { class: "li-sub body-medium" },
        sub,
        w.hr ? [h("span", { text: " ·" }), icon("favorite", "fill"), `${Math.round(w.hr.avg)}`] : null,
        S.notes[w.id] ? [h("span", { text: " ·" }), icon("chat_bubble")] : null,
      ),
    ),
    h("div", { class: "li-trail" }, h("span", { class: "score", text: duration(w.minutes) }), tagBadge(w)),
  );
}

// ---------- one walk or run ----------
PAGES.walk = (r) => {
  const w = walkById(r.id);
  if (!w) return notFoundView("That walk isn't in your journal.");
  const k = KIND[w.kind];
  const noun = k.label.toLowerCase();
  const actions = [];
  if (EDIT) {
    actions.push(iconButton("edit", `Edit ${noun}`, () => go("editwalk", w.id)));
    if (w.origin === "manual") actions.push(iconButton("delete", `Delete ${noun}`, () => deleteWalk(w)));
  }
  return {
    back: /^#\/(walk|editwalk|addwalk)/.test(previousHash) ? "#/activity" : previousHash,
    title: walkTitle(w),
    subtitle: `${dfDay.format(w.startedAt)}, ${dfTime.format(w.startedAt)}–${dfTime.format(w.endedAt)}`,
    nav: "activity",
    fab: false,
    actions,
    body: [
      h(
        "div",
        { class: "grid" },
        w.partOf
          ? h(
              "div",
              { class: "card tonal wide" },
              h("p", { class: "body-medium" }, `Recorded during a match you logged, so it counts as part of that match. `, h("a", { href: href("match", w.partOf), text: "Open the match" })),
            )
          : null,
        walkHero(w),
        whatCard(w),
        walkStatsCard(w),
        walkChartCard(w),
        w.splits.length ? splitsCard(w) : null,
        // Zones need a max heart rate, which comes from your matches (or Settings).
        w.hr && w.hr.zones.some((sec) => sec > 0) ? zonesCard(w) : null,
        walkEffortCard(w),
        feelCard(w, noun),
        walkSource(w),
      ),
    ],
  };
};

function walkHero(w) {
  const k = KIND[w.kind];
  const label =
    w.tag === "workout" ? `${k.label} · workout` : w.tag === "everyday" ? `Everyday walking${w.label ? ` · ${w.label}` : ""}` : w.tag === "review" ? "Not sorted yet" : "Hidden";
  const sub = [w.distanceKm != null ? duration(w.minutes) : null, w.paceSecPerKm != null ? `${paceText(w.paceSecPerKm)} /km` : null, w.steps != null ? `${int(w.steps)} steps` : null].filter(Boolean);
  return h(
    "div",
    { class: `card ${w.tag === "workout" ? "accent" : "tonal"} wide` },
    h(
      "div",
      { class: "row", style: "align-items:flex-start;justify-content:space-between" },
      h(
        "div",
        {},
        h("div", { class: "label-large", text: label }),
        w.distanceKm != null ? h("div", { class: "big-number" }, km(w.distanceKm), h("span", { class: "title-large", text: " km" })) : h("div", { class: "big-number", text: duration(w.minutes) }),
        sub.length ? h("div", { class: "title-medium", text: sub.join(" · ") }) : null,
      ),
      h("span", { class: "li-lead", style: "width:48px;height:48px;background:rgba(0,0,0,0.08);color:inherit" }, icon(k.icon)),
    ),
  );
}

/** What it was: workout, everyday walking (where) or not a walk at all. */
function whatCard(w) {
  const card = h("div", { class: "card half" });
  let picking = false;
  const paint = () => {
    const parts = [cardHead("What was it?", "help")];
    if (w.tag === "review") parts.push(h("p", { class: "body-medium", style: "margin-bottom:12px", text: `Your Fitbit spotted this ${w.kind} by itself. ${looksLike(w)}` }));
    const effect =
      w.tag === "workout"
        ? "Counts towards your stamina."
        : w.tag === "everyday"
          ? `${w.label ? `${w.label}: ` : ""}counts towards your steps, not your stamina.`
          : w.tag === "hidden"
            ? "Hidden: it doesn't count anywhere."
            : "It won't count towards your stamina until you say.";
    if (!EDIT) {
      parts.push(h("p", { class: "body-medium", text: effect }));
    } else if (picking) {
      parts.push(
        placePicker(w, () => {
          picking = false;
          paint();
        }),
      );
    } else {
      const choose = (key) => {
        if (key === "everyday") {
          picking = true;
          paint();
        } else tagWalk(w, key);
      };
      const options = [
        ["workout", "Workout", "bolt"],
        ["everyday", "Everyday", "storefront"],
      ];
      if (w.origin !== "manual") options.push(["hidden", `Not a ${w.kind}`, "visibility_off"]);
      parts.push(
        h(
          "div",
          { class: "segmented", role: "group", "aria-label": "What it was" },
          options.map(([key, label, ic]) => h("button", { class: "seg-btn", type: "button", "aria-pressed": String(w.tag === key), onclick: () => choose(key) }, icon(w.tag === key ? "check" : ic), label)),
        ),
        h("p", { class: "body-small muted", style: "margin-top:10px", text: effect }),
        w.tag === "everyday"
          ? h(
              "div",
              { class: "card-foot" },
              h(
                "button",
                {
                  class: "btn text small",
                  type: "button",
                  onclick: () => {
                    picking = true;
                    paint();
                  },
                },
                icon("storefront"),
                w.label ? "Change the place" : "Add the place",
              ),
            )
          : null,
      );
    }
    fill(card, parts);
  };
  paint();
  return card;
}

function walkStatsCard(w) {
  const distSub = w.distanceFrom === "steps" ? "from your steps" : w.distanceFrom === "you" ? "entered by you" : null;
  const moving = w.activeMinutes != null && w.activeMinutes < w.minutes - 0.5 ? `${duration(w.activeMinutes)} moving` : null;
  return h(
    "div",
    { class: "card wide" },
    h(
      "div",
      { class: "stats four" },
      stat("Time", duration(w.minutes), null, moving, "timer"),
      stat("Distance", km(w.distanceKm), w.distanceKm != null ? "km" : null, distSub, "route"),
      stat("Pace", paceText(w.paceSecPerKm), w.paceSecPerKm != null ? "/km" : null, null, "speed"),
      stat("Steps", int(w.steps), null, w.cadenceSpm ? `${int(w.cadenceSpm)} a minute` : null, "steps"),
      stat("Avg heart rate", w.hr ? int(w.hr.avg) : "–", w.hr ? "bpm" : null, w.hr ? `max ${w.hr.max}` : null, "favorite"),
      w.elevationM != null ? stat("Climbed", int(w.elevationM), "m", null, "landscape") : null,
      w.calories ? stat("Calories", int(w.calories), "kcal", null, "bolt") : null,
      w.vo2max != null ? stat("VO₂ max", one(w.vo2max), null, null, "monitor_heart") : null,
    ),
  );
}

function walkChartCard(w) {
  if (!w.chart || w.chart.hr.length < 2) {
    return h(
      "div",
      { class: "card wide" },
      cardHead("Heart rate", "monitor_heart"),
      h("p", { class: "body-medium muted", text: EDIT ? "No heart rate for this one yet. Let your Fitbit sync to its app, then sync here." : "No heart rate for this one." }),
      EDIT && S.google && S.google.connected
        ? h("div", { class: "card-foot" }, h("button", { class: "btn tonal", type: "button", disabled: syncing, onclick: () => syncNow() }, icon("sync"), "Sync now"))
        : null,
    );
  }
  const c = w.chart;
  const around = ([a, b]) => {
    const pad = Math.min(60, (b - a) * 0.08);
    return [a - pad, b + pad];
  };
  const tabs = [[`Whole ${w.kind}`, null], ...c.segments.map((seg, k) => [c.names[k], around(seg)])];
  return h(
    "div",
    { class: "card wide" },
    cardHead("Heart rate", "monitor_heart"),
    zoomable(tabs, (range) => effortChart({ sport: w.kind, score: [], chart: c }, range)),
    legend([
      ["line", "var(--c-hr)", "Heart rate"],
      ["swatch", "var(--rest)", c.rests.length ? "Paused, before and after" : "Before and after"],
    ]),
  );
}

function splitsCard(w) {
  const paces = w.splits.map((sp) => (sp.distanceM ? sp.sec / (sp.distanceM / 1000) : null));
  const known = paces.filter((p) => p != null).map(Math.round);
  // Bold only when the splits differ.
  const fastest = known.length > 1 && Math.min(...known) < Math.max(...known) ? Math.min(...known) : null;
  return h(
    "div",
    { class: "card half" },
    cardHead("Splits", "flag"),
    h(
      "table",
      { class: "splits" },
      h("thead", {}, h("tr", {}, h("th", { text: "" }), h("th", { text: "Time" }), h("th", { text: "Pace /km" }), h("th", { text: "Heart rate" }))),
      h(
        "tbody",
        {},
        w.splits.map((sp, i) =>
          h(
            "tr",
            { class: fastest != null && paces[i] != null && Math.round(paces[i]) === fastest ? "best" : null },
            h("td", { text: sp.label }),
            h("td", { text: clock(sp.sec) }),
            h("td", { text: paces[i] != null ? paceText(paces[i]) : "–" }),
            h("td", { text: sp.hr != null ? `${sp.hr} bpm` : "–" }),
          ),
        ),
      ),
    ),
    fastest != null ? h("p", { class: "body-small muted", style: "margin-top:8px", text: "Your quickest split is in bold. A last split as quick as the first means you paced it well." }) : null,
  );
}

function walkEffortCard(w) {
  if (w.beatsPerKm == null) return null;
  const others = workouts(w.kind)
    .filter((x) => x.id !== w.id && x.beatsPerKm != null)
    .map((x) => x.beatsPerKm)
    .sort((a, b) => a - b);
  const usual = others.length >= 2 ? others[Math.floor(others.length / 2)] : null;
  return h(
    "div",
    { class: "card half" },
    cardHead("Effort", "speed"),
    effRow("Effort per km", int(w.beatsPerKm), "beats", usual, w.beatsPerKm, true, "Heartbeats above your resting rate for each km. It drops as your stamina improves."),
    w.hr && w.hr.load != null ? h("p", { class: "body-small muted", style: "margin-top:12px", text: `Load ${w.hr.load} (zone-weighted minutes), counted in your training load${w.tag === "workout" ? "" : " once it's a workout"}.` }) : null,
  );
}

function walkSource(w) {
  const bits = [w.origin === "manual" ? "Added by you." : w.origin === "started" ? `Started in the Google Health app${w.hasGps ? ", with GPS" : ""}.` : "Spotted by your Fitbit by itself."];
  if (w.edited) bits.push("You changed its times, so its steps were counted again minute by minute.");
  if (w.distanceFrom === "steps") bits.push("Distance worked out from your steps and your usual stride.");
  if (w.hr) bits.push(`Heart rate covers ${Math.round(w.hr.coverage * 100)}% of it.`);
  return h("p", { class: "body-small muted wide", style: "padding:4px 8px 8px", text: bits.join(" ") });
}

async function deleteWalk(w) {
  const ok = await confirmDialog({ title: `Delete this ${w.kind}?`, text: "Its notes go too. Your Fitbit's data isn't touched.", confirm: "Delete", danger: true });
  if (!ok) return;
  const res = await api(`/api/walks/${encodeURIComponent(w.id)}`, "DELETE");
  if (!res.ok) {
    snack(res.message);
    return;
  }
  S = res.state;
  location.replace(href("activity"));
  snack(`${KIND[w.kind].label} deleted.`);
}

// ---------- add or change a walk or run ----------
let walkDraft = null;
let walkDraftFor = null;
let walkFormHost = null;

PAGES.addwalk = (r) => {
  if (!EDIT) return notFoundView("Sign in to add a walk or run.");
  return walkFormView(null, KIND[r.id] ? r.id : "walk");
};

PAGES.editwalk = (r) => {
  if (!EDIT) return notFoundView("Sign in to change a walk or run.");
  const w = walkById(r.id);
  if (!w) return notFoundView("That walk isn't in your journal.");
  return walkFormView(w, null);
};

function walkFormView(w, kind) {
  const key = w ? `edit:${w.id}` : `new:${kind}`;
  if (!walkDraft || walkDraftFor !== key) {
    walkDraft = newWalkDraft(w, kind);
    walkDraftFor = key;
  }
  walkFormHost = h("div", { class: "log-form" });
  renderWalkForm();
  return {
    full: true,
    close: closeWalkForm,
    title: w ? `Edit ${KIND[w.kind].label.toLowerCase()}` : "Add a walk or run",
    actions: [h("button", { class: "btn filled small", type: "button", text: "Save", onclick: saveWalkDraft })],
    body: [walkFormHost],
  };
}

function newWalkDraft(w, kind) {
  const touched = { kind: false, times: false, distance: false, tag: false };
  if (w) {
    const note = S.notes[w.id];
    const entry = S.walkEntries[w.id];
    return {
      id: w.id,
      manual: w.origin === "manual",
      kind: w.kind,
      date: dayKey(w.startedAt),
      time: hhmm(new Date(w.startedAt)),
      end: hhmm(new Date(w.endedAt)),
      recorded: w.recorded,
      resetTimes: false,
      distance: entry && entry.distanceKm != null ? String(entry.distanceKm) : "",
      trackerKm: w.distanceFrom === "tracker" ? w.distanceKm : null,
      tag: w.tag === "review" ? null : w.tag,
      label: w.label || "",
      hasEntry: Boolean(entry),
      touched,
      rpe: note ? note.rpe : null,
      text: note ? note.text : "",
      dirty: false,
    };
  }
  // Just back from it: half an hour ending now, rounded to 5 minutes.
  const end = new Date(Math.floor(Date.now() / 300_000) * 300_000);
  const start = new Date(end.getTime() - 30 * 60_000);
  return {
    id: null,
    manual: true,
    kind,
    date: dayKey(start.getTime()),
    time: hhmm(start),
    end: hhmm(end),
    recorded: null,
    resetTimes: false,
    distance: "",
    trackerKm: null,
    tag: "workout",
    label: "",
    hasEntry: false,
    touched: { kind: true, times: true, distance: true, tag: true },
    rpe: null,
    text: "",
    dirty: false,
  };
}

function renderWalkForm() {
  if (!walkFormHost || !walkDraft) return;
  const d = walkDraft;
  const change = (field) => {
    d.dirty = true;
    if (field) d.touched[field] = true;
  };
  const seg = (options, current, onPick, label) =>
    h(
      "div",
      { class: "segmented", role: "group", "aria-label": label },
      options.map(([key, text, ic]) => h("button", { class: "seg-btn", type: "button", "aria-pressed": String(current === key), onclick: () => onPick(key) }, icon(current === key ? "check" : ic), text)),
    );
  const timeInput = (key, type) =>
    h("input", {
      type,
      value: d[key],
      required: true,
      max: type === "date" ? dayKey(Date.now()) : null,
      oninput: (e) => {
        d[key] = e.target.value;
        d.resetTimes = false;
        change("times");
      },
    });
  const recorded = d.recorded ? `${dfTime.format(d.recorded[0])}–${dfTime.format(d.recorded[1])}` : null;
  const timesDiffer = d.recorded && (d.touched.times || d.time !== hhmm(new Date(d.recorded[0])) || d.end !== hhmm(new Date(d.recorded[1])));
  const places = [...new Set([...PLACES, ...allWalks().map((x) => x.label).filter(Boolean)])];
  const tagOptions = [
    ["workout", "Workout", "bolt"],
    ["everyday", "Everyday", "storefront"],
  ];
  if (!d.manual) tagOptions.push(["hidden", `Not a ${d.kind}`, "visibility_off"]);

  fill(
    walkFormHost,
    formSection(
      "Walk or run",
      KIND[d.kind].icon,
      seg(
        [
          ["walk", "Walk", "directions_walk"],
          ["run", "Run", "directions_run"],
        ],
        d.kind,
        (k) => {
          d.kind = k;
          change("kind");
          renderWalkForm();
        },
        "Walk or run",
      ),
    ),
    formSection(
      "When",
      "schedule",
      h("div", { class: "fields" }, h("div", { class: "wide" }, field("Date", timeInput("date", "date"))), field("Started (roughly)", timeInput("time", "time")), field("Finished (roughly)", timeInput("end", "time"))),
      recorded
        ? h(
            "div",
            { class: "row wrap", style: "margin:8px 4px 0" },
            h("span", { class: "field-help", style: "margin:0", text: `Your Fitbit recorded ${recorded}. Change the times if it started late or stopped early; steps are counted again for your times.` }),
            timesDiffer
              ? h(
                  "button",
                  {
                    class: "btn text small",
                    type: "button",
                    onclick: () => {
                      d.date = dayKey(d.recorded[0]);
                      d.time = hhmm(new Date(d.recorded[0]));
                      d.end = hhmm(new Date(d.recorded[1]));
                      d.resetTimes = true;
                      change("times");
                      renderWalkForm();
                    },
                  },
                  icon("undo"),
                  "Use the Fitbit's times",
                )
              : null,
          )
        : h("p", { class: "field-help", style: "margin:8px 4px 0", text: "Rough times are fine. Steps and heart rate come from your Fitbit for that time." }),
    ),
    formSection(
      "Distance",
      "route",
      field(
        "Distance (km)",
        h("input", {
          type: "number",
          inputmode: "decimal",
          min: "0.01",
          max: "300",
          step: "0.01",
          value: d.distance,
          placeholder: d.trackerKm != null ? String(d.trackerKm) : "",
          oninput: (e) => {
            d.distance = e.target.value;
            change("distance");
          },
        }),
        d.trackerKm != null ? `Your Fitbit measured ${km(d.trackerKm)} km. Only fill this in if that's wrong.` : "Leave it empty and it's worked out from your steps.",
      ),
    ),
    formSection(
      "What was it?",
      "help",
      seg(
        tagOptions,
        d.tag,
        (t) => {
          d.tag = t;
          change("tag");
          renderWalkForm();
        },
        "What it was",
      ),
      h(
        "p",
        { class: "field-help", style: "margin:8px 4px 0" },
        d.tag === "workout"
          ? "Counts towards your stamina: pace, distance each week and effort per km."
          : d.tag === "everyday"
            ? "Counts towards your steps, not your stamina."
            : d.tag === "hidden"
              ? "Hidden: it won't count anywhere."
              : "Not sorted yet: it won't count towards your stamina until you choose.",
      ),
      d.tag === "everyday"
        ? h(
            "div",
            { style: "margin-top:16px" },
            field(
              "Where (optional)",
              h("input", {
                type: "text",
                value: d.label,
                list: "places",
                maxlength: "30",
                autocapitalize: "words",
                placeholder: "Mall, shopping, errands…",
                oninput: (e) => {
                  d.label = e.target.value;
                  change("tag");
                },
              }),
            ),
            h("datalist", { id: "places" }, places.map((p) => h("option", { value: p }))),
          )
        : null,
    ),
    formSection(
      "How it felt",
      "edit_note",
      rpeInput(d.rpe, (v) => {
        d.rpe = v;
        d.dirty = true;
      }),
      h("div", { style: "height:20px" }),
      field(
        "Comment",
        h("textarea", {
          rows: "3",
          maxlength: "2000",
          value: d.text,
          placeholder: "Legs, breathing, weather, the route…",
          oninput: (e) => {
            d.text = e.target.value;
            d.dirty = true;
          },
        }),
      ),
    ),
    h(
      "div",
      { class: "form-actions" },
      d.id && !d.manual && d.hasEntry ? h("button", { class: "btn text", type: "button", onclick: undoWalkChanges }, icon("undo"), "Undo my changes") : null,
      h("span", { class: "spacer" }),
      h("button", { class: "btn text", type: "button", text: "Cancel", onclick: closeWalkForm }),
      h("button", { class: "btn filled", type: "button", onclick: saveWalkDraft }, icon("check"), "Save"),
    ),
  );
}

function walkPayload() {
  const d = walkDraft;
  const p = { note: { text: d.text, rpe: d.rpe } };
  if (d.id) p.id = d.id;
  if (d.touched.kind) p.kind = d.kind;
  if (d.resetTimes && !d.manual) {
    p.startedAt = null;
    p.endedAt = null;
  } else if (d.touched.times) {
    const [y, mo, day] = (d.date || "").split("-").map(Number);
    const [hh, mm] = (d.time || "").split(":").map(Number);
    const [eh, em] = (d.end || "").split(":").map(Number);
    if (!y || !Number.isFinite(hh) || !Number.isFinite(eh)) return "Enter the date and roughly when you started and finished.";
    const start = new Date(y, mo - 1, day, hh, mm || 0);
    const end = new Date(y, mo - 1, day, eh, em || 0);
    // Finishing "before" the start means it ran past midnight.
    if (end <= start) end.setDate(end.getDate() + 1);
    p.startedAt = start.getTime();
    p.endedAt = end.getTime();
    p.utcOffsetMinutes = -start.getTimezoneOffset();
  }
  if (d.touched.distance) p.distanceKm = d.distance === "" ? null : Number(d.distance);
  if (d.touched.tag) {
    p.tag = d.tag;
    p.label = d.tag === "everyday" ? d.label : null;
  }
  return p;
}

async function saveWalkDraft() {
  if (saving || !walkDraft) return;
  const payload = walkPayload();
  if (typeof payload === "string") {
    snack(payload);
    return;
  }
  saving = true;
  for (const b of document.querySelectorAll(".log-form .btn.filled, .topbar .btn.filled")) b.disabled = true;
  const res = await api("/api/walks", "POST", payload);
  saving = false;
  for (const b of document.querySelectorAll(".log-form .btn.filled, .topbar .btn.filled")) b.disabled = false;
  if (!res.ok) {
    snack(res.message, { long: true });
    return;
  }
  const newTimes = payload.startedAt !== undefined;
  S = res.state;
  walkDraft = null;
  walkDraftFor = null;
  location.replace(href("walk", res.id));
  // New times need their heart rate (and steps) from Google Health.
  const fetch = newTimes && S.google && S.google.connected;
  snack(fetch ? "Saved. Fetching heart rate…" : "Saved.");
  if (fetch) syncNow({ quiet: true });
}

async function undoWalkChanges() {
  const d = walkDraft;
  const ok = await confirmDialog({ title: "Undo your changes?", text: "Its times, distance and what it was go back to what your Fitbit recorded. Your notes stay.", confirm: "Undo" });
  if (!ok) return;
  const res = await api(`/api/walks/${encodeURIComponent(d.id)}`, "DELETE");
  if (!res.ok) {
    snack(res.message);
    return;
  }
  S = res.state;
  walkDraft = null;
  walkDraftFor = null;
  location.replace(href("walk", d.id));
  snack("Back to your Fitbit's version.");
}

async function closeWalkForm() {
  if (walkDraft && walkDraft.dirty) {
    const ok = await confirmDialog({ title: "Discard your changes?", text: "What you've entered here will be lost.", confirm: "Discard", danger: true });
    if (!ok) return;
  }
  const back = walkDraft && walkDraft.id ? href("walk", walkDraft.id) : previousHash || "#/activity";
  walkDraft = null;
  walkDraftFor = null;
  location.hash = back;
}
