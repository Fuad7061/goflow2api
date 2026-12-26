# flowgoogle2api

OpenAI-compatible image generation & editing proxy for [Google Flow](https://flow.google.com) — with an English **Bento Dashboard + Playground + Live Settings + API Docs**, engineered for **5–10+ account pools**, **always-active cookies**, **zero-storage 3rd-party temp hosting**, and **1-click Coolify 24/7 deployment**.

> Unofficial project. Flow's web RPCs are not a public API and may change upstream.

## Key Features

- **Dashboard at `/`:** Clean English UI with live SSE updates (no heavy polling):
  - **Overview:** KPIs, 24h/total request counts, per-model breakdown, Pool Router grid, quick cURL
  - **Playground:** Generate & Edit with saved prompt templates, resolution badge, and dual link cards
  - **Accounts:** Add/Edit modal with **live cookie auto-check**, **quick-add `LSID` box**, **per-account proxy**, daily quota limit, notes, tags, priority, live **Test**, **Refresh**, **Reset**, and **bulk actions**
  - **Gallery:** Browse/download/delete locally cached images + **Clear All Storage** button
  - **Logs:** Search/paginate/delete + automatic **log retention** (`LOG_RETENTION_DAYS=7`) & size rotation
  - **API Docs:** Ready-to-copy `curl` & Python examples using your live Base URL
  - **Settings:** Customize API keys, proxy, rate limit, concurrency, cooldowns, cookie refresh, idle shutdown, 3rd-party temp host, log retention, and webhook alerts — **saved live without restarting**
  - **System:** Doctor diagnostics, CPU/RAM/tab stats, and 1-click **Backup & Restore JSON**
- **Low CPU & RAM (Zero Zombie Processes):**
  - Single shared headless Chrome with LRU context cap (`MAX_BROWSER_SLOTS=4`), heavy resource blocking, lazy start, idle tab close, full idle Chrome shutdown (`CHROME_IDLE_CLOSE_MS`), and `SIGKILL` safety fallback.
  - Docker uses `init: true` (`tini`) + `stop_grace_period: 15s` + `HEALTHCHECK`.
- **Zero-Storage Temp Hosting (Default Priority #1):**
  - Uploads to **`tmpfiles.org`** (default, 48h max) or **`litterbox.catbox.moe`** (72h) first and skips saving to VPS disk (`KEEP_LOCAL_COPY=false`) unless the upload fails.

## Deploy 24/7 on Coolify (No SSH Needed)

1. Push this repository to **GitHub** (`.gitignore` already excludes `.env`, `data/` secrets, and `*.exe`).
2. In **Coolify UI**: click **+ New Resource** → **Docker Compose** → select your GitHub repo.
3. Coolify automatically uses [docker-compose.yml](docker-compose.yml), which sets up:
   - Persistent **named volume `flow_data:/app/data`** → **accounts, cookies, settings, templates, stats & logs are NEVER lost during redeploys**.
   - Automatic `HEALTHCHECK`, `init: true` (zombie reaping), `shm_size: 1gb`, and `restart: unless-stopped`.
4. Set your domain in Coolify (optional env vars — smart defaults are already set):
   - `AUTH_KEY` — defaults to **`admin123`** (change it anytime in the **Settings** tab)
   - `PUBLIC_BASE_URL` — auto-detected from your hosted domain when left empty
5. Click **Deploy**.
6. Open your Coolify URL, click **Key** (top right), enter **`admin123`** (or your custom `AUTH_KEY`), then go to **Accounts → + Add Account** and paste your cookies.

## Importing Cookies

1. Sign in to [flow.google.com](https://flow.google.com) in Chrome.
2. Open DevTools (`F12`) → **Network** → refresh → click any `flow.google.com` request → copy the full `Cookie` request header.
3. Open **Accounts → + Add Account** → paste the header.
   - The modal **auto-checks** every required cookie (`OSID`, `SAPISID`, `SID`, `LSID`).
   - If `LSID` is missing, paste just the `LSID` value from `accounts.google.com → Application → Cookies → LSID` into the **Quick-Add LSID** box and click **Append**.
4. Click **Validate & Save**.

> **Tip:** Avoid actively using the same Google account in desktop Chrome at the same time as the server, or Google may rotate cookies out from under the server.

## Run Locally

```bash
npm install
cp .env.example .env   # optional on localhost
npm start
```

Open **http://localhost:3000/**.

## Development & Tests

```bash
npm run typecheck
npm run build
npm test
```

## License

[MIT](LICENSE)
