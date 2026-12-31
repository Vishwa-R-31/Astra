![Astra • Steam patch alerts for Discord, with a sample Deep Rock Galactic build notification](docs/astra.svg)

<p align="center">
  <strong>Catch a Steam build change before the next game night.</strong><br>
  <a href="#discord-preview">Discord preview</a> ·
  <a href="#pick-your-feed">Pick your feed</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#command-guide">Commands</a> ·
  <a href="#under-the-hood">How it works</a>
</p>

Astra watches the public branch of Steam games and posts build changes to a Discord channel. Each alert links to the game and its SteamDB patch page. You can see which build replaced the old one, when it changed, and who needs a heads-up.

## Discord preview

<p align="center">
  <a href="docs/discord-preview.webp">
    <img src="docs/discord-preview.webp" width="650" alt="Discord alert from Astera for Resident Evil Requiem showing public build 23634047 changing to 27285300, a View Patch button, and the game banner">
  </a>
</p>

<p align="center">
  <strong>Resident Evil Requiem</strong> · <code>23634047 → 27285300</code> · <a href="https://steamdb.info/patchnotes/27285300/">View patch on SteamDB ↗</a>
</p>

## Pick your feed

**Try it locally** · Open [docs/demo.html](docs/demo.html) in a browser after cloning the repo. Switch modes and drag the player threshold to see which alerts survive. The demo uses sample data and works offline without a token.

Or expand a mode below to see the same three builds through different filters.

<details>
<summary><strong>01　All games</strong>　·　Show all three alerts</summary>

Use a dedicated high-volume channel for every public build change Astra detects.

| Game | Why it appears |
| --- | --- |
| Deep Rock Galactic | Tracked by your server |
| Orbit Rally | Public build changed |
| Star Orchard | Public build changed |

Choose **All games** in `/track mode`. Newly configured servers start here.

</details>

<details>
<summary><strong>02　Popular games</strong>　·　Show two alerts</summary>

Set `POPULAR_MIN_PLAYERS=5000` and choose **Popular games** in `/track mode`.

| Game | Result |
| --- | --- |
| Deep Rock Galactic · 900 online | Sent because your server tracks it |
| Orbit Rally · 7,600 online | Sent because it clears the threshold |
| Star Orchard · 1,200 online | Deferred for another check |

These sample counts assume the last two games are outside the watchlist and recent popularity catalogue. Both lists can qualify a game even below the threshold.

</details>

<details>
<summary><strong>03　Selected games</strong>　·　Show one alert</summary>

Choose **Selected games** in `/track mode`, then run `/track add game:548430`. With only Deep Rock Galactic on your list, only its updates appear. Use `/track list` to review your picks.

</details>

**Changing modes clears that server’s pending and deferred alerts.** Messages already posted stay in Discord. Other servers keep their own queues.

## Quick start

Use a [compatible Node.js release](package.json) and a dedicated [Discord application](https://discord.com/developers/applications). Astra replaces the application's global command list on startup. Invite the bot with `bot` and `applications.commands` and grant **View Channel**, **Send Messages** and **Embed Links** in the target channel.

```sh
git clone https://github.com/Vishwa-R-31/Astra.git
cd Astra
npm ci
```

1. Copy `.env.example` to `.env` and set `DISCORD_TOKEN` locally. Keep the token private.
2. Run `npm start` or open this folder in VS Code and press **F5**.
3. In Discord, choose **Selected games** with `/track mode` for a quiet first run. Run `/setchannel` and choose your destination.
4. Run `/test` before setting a role. A sample build card should appear. Add a game with `/track add` and check `/status`.

<details>
<summary><strong>Configuration</strong>　·　Defaults and optional overrides</summary>

| Variable | Default | Purpose |
| --- | --- | --- |
| `DISCORD_TOKEN` | Required | Bot token |
| `CHECK_SECONDS` | `60` | Scan interval in seconds, minimum 60 |
| `POPULAR_MIN_PLAYERS` | `100` | Concurrent player threshold for Popular mode |
| `WATCH_APP_IDS` | Empty | Comma-separated Steam IDs to include in Popular mode alongside built-in ID 3768760 |
| `TRACK_LIMIT` | `50` | Maximum games manually tracked per server |
| `DATABASE_PATH` | `./data/astra.sqlite` | SQLite file for state, queues and preferences |
| `BUILD_ARROW` | → | Build separator or accessible custom Discord emoji |

Restart after editing the environment. Back up the database and environment before upgrading.

</details>

## Command guide

Anyone can use `/help`. Other commands require **Manage Server**.

| Command | What it does |
| --- | --- |
| `/help` · `/status` | Browse commands or check connection, scan times and queue health |
| `/setchannel` · `/setrole` | Choose a destination and optional role. Omit the role to clear it |
| `/track mode` · `/track popular` | Choose any mode, or toggle between Popular and Selected |
| `/track add` · `/track remove` · `/track list` | Manage the server's games by name or Steam App ID |
| `/test` | Post a sample alert, including the configured role mention |
| `/check` | Request a Steam scan, subject to a 30-second cooldown |
| `/diagnose` | Inspect a game's known build, popularity and queued work |
| `/recover` | Retry deferred popularity checks for this server |

## Under the hood

```mermaid
flowchart TD
  A[Steam change feed] --> C[Compare public builds]
  B[Backup scan] --> C
  C --> D{Server filter}
  D -->|Eligible| E[SQLite delivery queue]
  D -->|Needs player count| F[Deferred checks]
  F -->|Qualifies| E
  E --> G{Still eligible?}
  G -->|Yes| H[Discord patch card]
  G -->|No| I[Discard stale alert]
```

<details>
<summary><strong>Missing a patch?</strong>　·　Follow the alert through the queue</summary>

1. Run `/status` to check that Steam is connected and the scanner is moving.
2. Run `/diagnose appid:548430` with your game's ID. Deferred entries are waiting for popularity checks. Add the game explicitly if you always want it in Popular mode.
3. Use `/test` to check delivery. A successful test confirms the channel works independently of Steam detection.
4. Use `/recover` to retry deferred checks. If Steam skips part of the change history, a backup scan can find the latest known build. Intermediate builds may be unavailable.

A public build change can happen without written patch notes. Scan time and delivery depend on Steam availability and queue size.

</details>

---

Built by [Vishwa R](https://github.com/Vishwa-R-31) · Node.js · discord.js · steam-user · SQLite
