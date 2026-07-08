# Running LEAVELUCK online

## What the server does
Rooms with 4-letter codes, quickplay with strangers, synced game seeds so the
whole room plays the same worlds, merged standings, the winner's phrase,
optional accounts (scrypt-hashed passwords), an all-time leaderboard
(`data.json`), and WebRTC voice signaling. **Zero dependencies** — the
WebSocket protocol is implemented in the file itself. No npm install, ever.

## Local / LAN (free, tonight)
```
cd leaveluck-server
node server.js            # listens on :8080
```
Open `leaveluck.html`, PLAY ONLINE, server URL `ws://localhost:8080`.
Friends on your wifi use `ws://YOUR-LAN-IP:8080`.

## Internet hosting (checked July 2026)
- **Render** — still has a real free tier (750 instance-hours/mo), but free
  services spin down after 15 min idle and cold-start ~1 min. Fine for
  scheduled sessions with friends; annoying for drop-in play. Paid Starter $7/mo.
- **Railway** — no free tier (one-time $5 trial credit). Hobby $5/mo with $5
  usage included; a tiny always-on service lands ~$5-9/mo.
- **Fly.io** — free tier ended Oct 2024; smallest machine ~$2/mo but real-world
  small apps land $8-25/mo with egress.
- **Hetzner Cloud** — ~€4.59/mo VPS; cheapest if you'll host several projects
  on one box (add Coolify for push-to-deploy).
So "almost free" honestly means: **free on Render with cold starts**, or
**~$5/mo always-on**. An 8-player room uses trivial CPU/RAM — the smallest
tier everywhere is plenty (hundreds of concurrent rooms on 512 MB).

Set the port with `PORT` env var. For public play put TLS in front
(platforms do it automatically; on a VPS use Caddy: `caddy reverse-proxy
--from wss.yourdomain.com --to localhost:8080`), then use `wss://` in the client.

## The two online modes
- **v1 (shipped): synced parallel worlds.** Every player gets the same seeds,
  same arenas, same bots — you race the same series and standings merge on the
  server. Robust to lag; no desyncs possible.
- **v2 (protocol ready): one shared world.** The server already relays
  lockstep input frames (`in`/`frame` messages, 30 Hz). Turning it on needs the
  sims to accept 8 human inputs at once — the games' deterministic seeded sims
  were built for exactly this; it's a per-game input-plumbing pass.

## Voice
Voice is WebRTC peer-to-peer (mesh, up to 8) — the server only passes
signaling notes, so it adds no hosting cost. Proximity attenuation has a hook
(`setPeerDistance`) that activates when shared-world mode ships positions.

## Donations / LLC (not legal advice)
You don't need an LLC to accept tips — Ko-fi, Buy Me a Coffee, GitHub
Sponsors, or a Stripe Payment Link work as an individual, and for a for-profit
project those "donations" are just taxable income (they're not charitable
gifts; only 501(c)(3) nonprofits give donors deductions). An LLC's real gift is
liability separation and cleaner books once real money or real users show up —
in most US states it costs ~$50-500 to form plus annual fees. Common path:
start as an individual with a tip jar; form the LLC when revenue or risk makes
it worth a lawyer's hour. Talk to an actual accountant/lawyer at that point.
