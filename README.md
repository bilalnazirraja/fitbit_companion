# Performance Journal

A sports journal for **squash, padel and golf**, plus your **walks, runs, steps and sitting time**.
Score a match live as you play, or log it after; your Fitbit adds the heart rate through the Google
Health API. Anyone can sign in with Google and keep their own private journal. The owner's journal
doubles as a public demo.

## Run your own

1. **Fork** this repo and import it in [Vercel](https://vercel.com).
2. **Storage:** in the Vercel project, Storage → Create Database → **Upstash for Redis** (free) →
   connect it.
3. **Google Cloud** ([console](https://console.cloud.google.com)): create a project, enable the
   **Google Health API**, add the three `googlehealth.*.readonly` scopes (activity_and_fitness,
   health_metrics_and_measurements, sleep), and create a **Web application** OAuth client with
   redirect URI `https://<your-project>.vercel.app/oauth/callback`. The same client signs people
   in and connects their health data.
4. **Who can use it:** while the Google app is in Testing mode, only accounts listed under
   **Audience → Test users** (up to 100) can sign in, and health connections last 7 days. Opening
   it to everyone needs Google's verification of the app.
5. **Environment variables** in Vercel:

   | Name | Value |
   |---|---|
   | `SESSION_SECRET` | any long random string |
   | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | from step 3 |
   | `PUBLIC_URL` | `https://<your-project>.vercel.app` |
   | `OWNER_EMAIL` | your Google email: your journal becomes the public demo |
   | `OPENAI_API_KEY` | optional, turns on the AI coach |
   | `AI_MONTHLY_CAP_USD` | optional, most each account spends on AI a month (default 2) |

6. Deploy and sign in with Google. A new account is asked to connect its health data.

Local: `npm install`, put the same variables in `.env`, `npm run serve` → http://localhost:8787.
`npm test` runs the tests.

## How the key metrics work

- **Heart-rate zones:** time at 50/60/70/80/90%+ of your max heart rate (the highest seen in your
  matches, or set it in Settings).
- **Load:** zone-weighted minutes. A minute in zone 1 counts 1, in zone 5 counts 5.
- **Effort per point (squash) / game (padel) won:** heartbeats above your resting rate ÷ points or
  games won. Lower means you won more cheaply. Golf uses effort per hole.
- **Training load:** the last 7 days' load ÷ your usual week (last 28 days ÷ 4). 0.8–1.3 is the
  sweet spot; above 1.5 is a spike, when overuse injuries are most likely.
- **Felt vs heart rate:** how hard it felt (1–10) × minutes, compared with the heart-rate load.
  Feeling much harder than usual for the same load often means tiredness, poor sleep or illness.
- **Rally analysis** (squash scored point by point): win rate by score, pressure and momentum, each
  compared with what the same games would give by chance (rallies reshuffled within each game, 200
  times), so a strong opponent or an off day isn't mistaken for a pattern.
- **Match times:** live scoring times every point or hole. Matches logged afterwards use rough
  times, which snap to the Fitbit workout that covers them.
- **Sitting:** the tracker's sitting-still time each day, with sleep left out. Your goal is no sit
  longer than an hour (change it in Settings); days that meet it build a streak.
- **Steps:** the whole day's steps, and how many of them came in walks and runs counted as workouts.
- **Walks and runs:** what your Fitbit records (spotted by itself, or started in the Google Health
  app), or added by hand. Walks it spots wait for you to say what they were: a workout, everyday
  walking (the mall, errands) or not a walk. Only workouts count towards stamina. Change a walk's
  times and its steps are counted again minute by minute. A walk during a logged match is part of
  that match. Steps, sitting and walks are kept from 30 Nov 2026 (or a week before a journal's
  first sync); GPS routes aren't shown.
- **Effort per km:** heartbeats above resting for each km of a workout. It drops as stamina improves.
- **AI coach:** sends only summary numbers and your notes, answers under 90 words, saves answers so
  unchanged data is never paid for twice, and stops at the monthly cap.

---

Powered by [Rapteck](https://rapteck.com/)
