# House Music — a simpler HEOS controller

A small self-hosted web app that replaces the official HEOS app for the two things that actually matter:

1. Pick which **rooms** to play in.
2. Play music from **Spotify**.

Runs on your Mac, opens in any browser on your Wi-Fi (phone, tablet, laptop).

## Architecture (one paragraph)

A Node.js server on your Mac talks to your HEOS speakers over the local HEOS CLI protocol (TCP 1255). Spotify playback uses Spotify Connect — HEOS speakers register themselves as Spotify devices, so the server tells Spotify "play X on this speaker." The web UI is a single screen built with HeroUI + Tailwind, animated with framer-motion: now-playing card on top, zone tiles, then a Spotify search box that returns tracks, playlists, and albums.

## One-time setup

### 1. Install Node 20+

```sh
brew install node
```

### 2. Register a Spotify app

1. Go to https://developer.spotify.com/dashboard and create a free app.
2. In the app's settings, add this Redirect URI: `http://127.0.0.1:8080/api/spotify/callback`.
3. Copy the Client ID and Client Secret.

### 3. Configure this app

```sh
cd heos-controller
cp .env.example .env
# edit .env and paste your Spotify credentials
npm install
```

### 4. (Optional) Set HEOS speaker IP

The server auto-discovers a HEOS speaker via SSDP and remembers the last one it connected to (`~/.heos-controller/heos-host.json`). Later boots try that host first and fall back to SSDP only if it's unreachable. If discovery is flaky on your network, find any HEOS speaker's IP (it's in the official HEOS app under Settings → My Devices) and add to `.env`:

```
HEOS_HOST=192.168.1.42
```

### 5. Turn on Spotify Autoplay (recommended)

When you tap a track in this app, the server plays it inside its album context with a track offset — exactly what the official Spotify app does. If Spotify's account-level **Autoplay** is on, playback will keep going after the album ends with a stream of similar songs, just like a Spotify radio. There's no API to toggle it, so flip it once in the Spotify app:

> Spotify → Settings → Playback → **Autoplay similar songs when your music ends**

It's per-account, not per-device, so doing it once on any phone covers every speaker.

## Running

```sh
# dev mode (live reload for both server and web)
npm run dev

# production-style: build the web app and serve it from the Node server
npm start
```

Then open `http://localhost:8080` on your Mac, or `http://<your-mac-name>.local:8080` on any other device on the same Wi-Fi.

On first load, click the **Connect Spotify** banner and complete the OAuth flow in your browser. Tokens are stored at `~/.heos-controller/spotify-tokens.json` and refreshed automatically.

## Verifying everything works

In order, expect each of these to succeed:

1. **Server starts**: terminal shows `[heos] connected`.
2. **UI loads**: browser shows your zones as buttons.
3. **Spotify**: tap a zone, then search for a song → it plays in that room within a few seconds.
4. **Multi-room**: tap two zones, then play → both rooms play in sync.
5. **Phone**: open `http://<mac>.local:8080` in iPhone Safari → same UI, thumb-friendly.
6. **Tablet**: in iPad Safari, tap the share icon → "Add to Home Screen" → opens fullscreen.

## File layout

```
server/
  index.js          — bootstrap: HEOS discovery, Express + WebSocket entry
  app.js            — REST API, Spotify OAuth callback, /api/play orchestration
  heos.js           — HEOS CLI client (SSDP discovery + TCP protocol + FIFO)
  spotify.js        — Spotify Web API + token storage + refresh-error taxonomy
  state.js          — Shared in-memory state with change events
  zones.js          — Static zones config loader + resolve-against-players
  zones.json        — Zone → speaker-name mapping (edit to re-cluster)
  player-cache.js   — Grace-window cache that smooths transient HEOS dropouts
  persist.js        — Atomic JSON-on-disk store for recents, device cache, tokens
  wake.js           — Spotify Connect wake helpers
web/
  index.html
  vite.config.js
  tailwind.config.cjs, postcss.config.cjs
  src/
    App.jsx, main.jsx, api.js, reducer.js, index.css
    components/{NowPlaying,ZoneGrid,SearchResults,Backdrop,Banner,QuickPicks}.jsx
```

## Always-on hosting on a Raspberry Pi

The Mac works fine for testing, but it sleeps. For a "just works, all the time" setup, put the controller on a Raspberry Pi 5 (or 4) wired to your router. The whole thing fits on a microSD and pulls about 5 W.

### One-time Pi setup

1. **Flash the OS.** Raspberry Pi Imager → Pi OS Lite (64-bit). In the gear menu set: hostname `heos`, **username `pi`** with a password (Pi Imager 2023+ refuses to default to `pi` — the systemd unit and every path below assumes this user), enable SSH, fill in your Wi-Fi creds (or skip if you'll use Ethernet — recommended). Boot the Pi, wait ~60s. *If you used a different username, replace `/home/pi` everywhere below with `/home/<your-user>`.*
2. **SSH in:** `ssh pi@heos.local`. (If `.local` doesn't resolve from your Mac, grab the IP from your router's admin UI.)
3. **Reserve a stable IP** in your router's DHCP table — mDNS is usually fine, but a fixed IP is the painless fallback.
4. **Install Node 20+:**
   ```sh
   curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
   sudo apt install -y nodejs
   ```
5. **Clone, install, configure:**
   ```sh
   git clone https://github.com/ajfrank/heos-controller.git
   cd heos-controller && npm ci
   cp .env.example .env  # then edit:
   #   SPOTIFY_CLIENT_ID / SPOTIFY_CLIENT_SECRET — same values as on the Mac
   #   WS_ALLOWED_ORIGINS=http://heos.local:8080,http://<pi-ip>:8080
   npm run build:web
   ```
6. **One-time Spotify OAuth.** Spotify's OAuth callback URL is locked to `127.0.0.1`, so the consent screen has to be served from a browser whose `localhost:8080` is the *Pi's* `localhost:8080`. The SSH tunnel (`-L`) does exactly that — your Mac browser thinks it's hitting localhost, but the request lands on the Pi where Spotify's redirect can complete:
   - On the Pi: `node server/index.js`
   - On the Mac, in another terminal: `ssh -L 8080:localhost:8080 pi@heos.local`
   - On the Mac browser: open `http://127.0.0.1:8080`, click **Connect Spotify**, complete OAuth. The Pi writes `~/.heos-controller/spotify-tokens.json` and refreshes automatically forever after.
   - `Ctrl-C` the Pi server.
7. **Install the systemd unit** (auto-start at boot, restart on crash):
   ```sh
   sudo cp deploy/heos-controller.service /etc/systemd/system/
   sudo systemctl daemon-reload
   sudo systemctl enable --now heos-controller
   sudo journalctl -u heos-controller -f   # tail the logs; expect "[heos] connected"
   ```

That's it. From any device on the Wi-Fi, open `http://heos.local:8080` and add it to the Home Screen. See `docs/SETUP.md` for the iPad kiosk story.

### Updating later

```sh
cd ~/heos-controller
git pull && npm ci && npm run build:web
sudo systemctl restart heos-controller
```

If `git pull` complains about local changes (someone tweaked a file directly on the Pi), the safe reset is `git fetch origin && git reset --hard origin/main` — the only state outside the repo is `~/.heos-controller/` (Spotify tokens + recents) which is untouched.

## Out of scope for v1

- Sleep timers, alarms, EQ.
- Per-zone different audio sources at the same time.

## Troubleshooting

- **"No HEOS speaker responded to SSDP"**: your Mac must be on the same Wi-Fi as the speakers. Add `HEOS_HOST=<ip>` to `.env` to skip discovery.
- **"No Spotify Connect device matching HEOS player"**: the speaker has gone to sleep. Tap any control on it (or play one second of audio in the official HEOS app) to wake it up.
- **Auto-restart on a wedge (Pi)**: the controller exposes `/healthz` (200 when HEOS is connected, 503 otherwise). For a paranoid 30-second-MTTR safety net, add a cron job: `*/5 * * * * curl -fsS http://localhost:8080/healthz >/dev/null || sudo systemctl restart heos-controller`.
- **Spotify says "Reconnect" right after OAuth (Pi)**: the Pi's clock is wrong. Spotify's token expiry is absolute, so a Pi that booted before NTP synced will think every fresh token is already expired. Check with `timedatectl status` — `System clock synchronized:` should say `yes`. Pi OS Bookworm runs `systemd-timesyncd` by default; if NTP is blocked on your network, `sudo apt install -y systemd-timesyncd && sudo timedatectl set-ntp true`.
- **systemd unit fails with "Exec format error" or "No such file" (Pi)**: the unit's `ExecStart=` expects Node at `/usr/bin/node` (where the README's `apt install -y nodejs` puts it). If you used `nvm` instead, `which node` will show a path under `~/.nvm/...`. Either edit `ExecStart=` in `/etc/systemd/system/heos-controller.service` to that path, or symlink: `sudo ln -s "$(which node)" /usr/bin/node`. Then `sudo systemctl daemon-reload && sudo systemctl restart heos-controller`.
- **Backing up before the SD card dies (Pi)**: microSD cards do eventually wear out. Two scp lines from your Mac save you a re-OAuth and re-config dance after a card swap:
  ```sh
  scp -r pi@heos.local:.heos-controller ~/heos-backup
  scp pi@heos.local:heos-controller/.env ~/heos-backup/
  ```
  That captures Spotify tokens, recents, the device-id cache, and your Spotify app credentials. Restore on a fresh Pi by reversing each `scp` (after step 5 of the Pi setup, before step 6).
- **Wife still doesn't like it**: open an issue with what specifically would make it better.
