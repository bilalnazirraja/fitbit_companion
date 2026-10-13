// Server-rendered pages of the hosted app: sign-in, setup help and messages. The app itself is
// rendered by dashboard/render.ts.
import { dashboardCss, TEXT_FONT_URL } from "../dashboard/render.ts";

export function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

const LOGO = `<svg class="logo" viewBox="0 0 512 512" aria-hidden="true"><rect width="512" height="512" rx="112" fill="#121411"/><path d="M92 272h78l40-92 56 176 44-120 28 36h82" fill="none" stroke="#c6f432" stroke-width="36" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<meta name="theme-color" content="#f4f5ef" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#121411" media="(prefers-color-scheme: dark)">
<link rel="icon" href="/icon.svg" type="image/svg+xml">
<title>${esc(title)}</title>
<link rel="stylesheet" href="${TEXT_FONT_URL}">
<style>${dashboardCss}</style>
</head>
<body><main class="solo">${body}<p class="credit body-small">Powered by <a href="https://rapteck.com/" target="_blank" rel="noopener">Rapteck</a></p></main>
<script>addEventListener("pageshow", (e) => { if (e.persisted) location.reload(); });</script></body>
</html>`;
}

const GOOGLE_G = `<svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true"><path fill="#EA4335" d="M24 9.5c3.5 0 6.6 1.2 9.1 3.6l6.8-6.8C35.8 2.4 30.3 0 24 0 14.6 0 6.6 5.4 2.6 13.3l7.9 6.1C12.4 13.7 17.7 9.5 24 9.5z"/><path fill="#4285F4" d="M46.1 24.5c0-1.6-.1-3.1-.4-4.5H24v9h12.4c-.5 2.9-2.2 5.3-4.6 6.9l7.4 5.7c4.3-4 6.9-9.9 6.9-17.1z"/><path fill="#FBBC05" d="M10.5 28.6c-.5-1.4-.8-3-.8-4.6s.3-3.2.8-4.6l-7.9-6.1C.9 16.6 0 20.2 0 24s.9 7.4 2.6 10.7l7.9-6.1z"/><path fill="#34A853" d="M24 48c6.5 0 11.9-2.1 15.9-5.8l-7.4-5.7c-2.1 1.4-4.8 2.3-8.5 2.3-6.3 0-11.6-4.2-13.5-10l-7.9 6.1C6.6 42.6 14.6 48 24 48z"/></svg>`;

export function loginPage(error?: string, hasDemo = false): string {
  return page(
    "Sign in · Performance Journal",
    `<div class="card solo-card">
  ${LOGO}
  <h1 class="headline-small">Performance Journal</h1>
  <p class="body-medium muted">Your own private sports journal: log squash, padel and golf, and your Fitbit adds the heart rate. Sign in with the Google account your Fitbit uses.</p>
  ${error ? `<p class="field-error" role="alert">${esc(error)}</p>` : ""}
  <a class="btn outlined google" href="/auth/google" onclick="location.replace(this.href); return false">${GOOGLE_G}Sign in with Google</a>
  ${hasDemo ? `<p class="body-small"><a href="/">Just looking? See the demo journal</a></p>` : ""}
</div>`,
  );
}

export function messagePage(title: string, message: string, link = { href: "/", label: "Back to the app" }): string {
  return page(
    `${title} · Performance Journal`,
    `<div class="card solo-card">${LOGO}<h1 class="headline-small">${esc(title)}</h1><p class="body-medium muted">${esc(message)}</p><p><a class="btn filled" href="${esc(link.href)}">${esc(link.label)}</a></p></div>`,
  );
}

/** Shown instead of any data until the deployment is configured, so nothing is ever public. */
export function setupPage(missing: string[]): string {
  return page(
    "Setup needed · Performance Journal",
    `<div class="card solo-card">
  ${LOGO}
  <h1 class="headline-small">Almost there</h1>
  <p class="body-medium muted">This deployment still needs:</p>
  <ul class="body-medium">${missing.map((m) => `<li>${esc(m)}</li>`).join("")}</ul>
  <p class="body-small muted">Add them in your Vercel project (Settings → Environment Variables, or the Storage tab for Redis), then redeploy. See the README section "Run it on Vercel".</p>
</div>`,
  );
}
