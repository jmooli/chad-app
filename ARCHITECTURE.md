# Chad — app shell

A static, installable web app for personal training and health tracking. **This
repository contains no personal data and never will** — it is public, and is
published with GitHub Pages.

Saved records live in a separate **private** repository. The app reads and writes them
through the GitHub Contents API using a fine-grained personal access token that
the user pastes in on first run and which never leaves their browser.
Unfinished workout drafts also stay on the device until finished or discarded.

## Why it is built this way

GitHub Pages on a personal account cannot restrict access, so the published site
must be an empty shell. The token is therefore both the credential and the
access-control mechanism: with no token the app renders a setup screen and makes
no network request at all. A crawler that finds the URL gets nothing.

Every write is a git commit, which gives version history, rollback and an audit
trail for free — with no backend to run, pay for, or migrate off when it shuts
down. The same private repo is readable by an assistant through the GitHub
connector, which is how coaching and analysis happen without an API of our own.

## Constraints

- **No build step, no framework, no CDN.** Plain ES modules, plain CSS, hand-rolled
  SVG charts. The app must still run in a decade, and every dependency is a thing
  that can churn or vanish. It also means the whole app works offline.
- **No personal data in this repo.** Enforced by `.github/workflows/no-personal-data.yml`.
- **The data schema is owned by the data repo**, documented in its `README.md`.
  This app conforms to that contract; it does not define it.

## Layout

```
index.html              shell, noindex, PWA meta
manifest.webmanifest    installable app metadata
sw.js                   service worker — app shell only, never caches API responses
robots.txt              deny all
css/app.css             single stylesheet, incl. print styles for the clinical report
js/
  app.js                boot, hash router, token gate, error handling
  config.js             token + repository coordinates (localStorage)
  github.js             Contents API client: UTF-8-safe base64, SHA read-modify-write
  format.js             canonical JSON serialiser — MIRRORS the data repo's validate.mjs
  schema.js             client-side validation, mirrors the data repo's rules
  store.js              registries, year shards, all mutations
  workout-draft.js       device-local unfinished workouts, scoped to the data repo
  stats.js              aggregation and summary statistics
  chart.js              dependency-free SVG line charts
  ui.js                 toasts, modal, small helpers
  views/                setup, today, log, plan, progress, clinical, settings
```

## Things that will bite if changed carelessly

- **`js/format.js` mirrors `validate.mjs` in the data repo.** If the two disagree,
  every write from the app trips the data repo's CI with a formatting error.
- **Base64 must go through `TextEncoder`.** `btoa()` alone corrupts any non-Latin-1
  character — Finnish notes contain them routinely.
- **Writes must keep the SHA read-modify-write loop.** An assistant may be
  committing to the same file concurrently; on conflict the mutation is re-applied
  to freshly fetched content rather than overwriting it.
- **The service worker must not cache `api.github.com`.** Personal data must not
  sit in a browser cache, and a stale reading shown to a doctor is a real harm.

## Workout drafts

Today starts with a compact exercise overview and opens one exercise at a time.
Every input and structural edit is synchronously saved to localStorage, including
partially typed numbers and the open exercise. Drafts are separate from completed
sessions; no GitHub write happens until Finish workout / Save changes succeeds.

Drafts are versioned and scoped by repository owner, name and branch. Each date
and explicit historical edit gets its own slot, so changing dates or correcting
an older workout does not overwrite another unfinished workout. A successful
save or an explicit discard removes that draft. Failed saves keep it for retry;
storage failures are reported on screen rather than claiming the draft is safe.

The saved draft includes exercise names/equipment and rotation-day labels, so
the workout can reopen when the data API is unreachable. This fallback permits
continuing the existing draft; finishing and loading another date require a
connection. It never caches health readings or GitHub API responses, never
marks offline registries as loaded, and does not bypass the token gate.

These unfinished records are local to the browser/PWA and survive removing the
token. They are not a cross-device backup, and clearing site storage removes
them. They never enter this public repository.

## Running locally

```sh
python -m http.server 8000     # or any static server
# then open http://localhost:8000
```

A token is required to see anything beyond the setup screen. Service worker
registration is skipped outside HTTPS.

## Tests

```sh
npm install     # jsdom, for the view tests only
npm test
```

- `test/logic.test.mjs` — the serializer, UTF-8 base64, validation, progression,
  aggregation and charts. When a checkout of the private data repo sits beside
  this one, it also asserts that `format.js` reproduces the committed data files
  **byte for byte**. That check is the one that keeps app writes from tripping
  the data repo's CI, so run it locally before changing anything about formatting.
- `test/views.test.mjs` — every view rendered and interacted with under jsdom,
  against a fake GitHub, so `store.js` and `github.js` run for real.
- `test/workout.test.mjs` — draft recovery after a fresh module load, mobile
  accordion behavior, separate dates/edits, failed saves, unavailable storage,
  and offline startup with a saved workout.

