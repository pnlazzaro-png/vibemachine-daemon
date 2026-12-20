# vibemachine

The daemon for [Vibe Machine](https://getvibemachine.com), an iPhone control center
for the coding agents on your Mac. It runs on your Mac, starts Claude Code,
Codex or Gemini (through Google's Antigravity) sessions when your phone asks, and
streams each one to the app: the replies, the tool calls, the permission
prompts you answer from the phone, the commits and builds, before-and-after
screenshots, and a live view of the iOS simulator that takes your touches.

[Explore the Sessions board, compare two agents and see the iPhone app](https://getvibemachine.com/#tour)

Just curious what your Claude Code sessions have cost? This needs no phone
and no setup, and sends nothing anywhere:

```bash
npx vibemachine-daemon stats week    # or today, month, year, all
```

Vibe Machine is independent and is not affiliated with, endorsed by or
sponsored by Anthropic, OpenAI or Google. Claude and Claude Code are trademarks
of Anthropic; Codex and ChatGPT are trademarks of OpenAI; Antigravity and
Gemini are trademarks of Google.

## What you need

- A Mac with **Node 24 or newer**. `brew install node` is the easy way: with
  the nodejs.org installer, `npm install -g` wants `sudo`, and the daemon
  must be yours, not root's (`vibemachine` refuses to run as root).
- A Mac that is awake. The daemon keeps it awake while a turn runs; between
  turns a sleeping Mac doesn't answer the phone. On a desktop, turn on "Wake
  for network access" (System Settings, Energy); a laptop with its lid shut
  is asleep.
- **One coding agent**, installed and signed in with your own account. Any
  one of the three is enough, and you can have more: **Claude Code** (run
  `claude` once in a terminal and sign in), **Codex** (`codex login`), or
  Google's **Antigravity** CLI (`agy acp --login`). The daemon uses the
  sign-in on your Mac. It provides its own pinned Codex runtime by default
  and uses your local Claude Code or Antigravity installation.
  `vibemachine doctor` says which are ready.
- Your repos in one folder (`~/dev` by default; `PROJECTS_DIR` changes it).
- Optional: **Tailscale** on the Mac and the phone, to reach the Mac away
  from home. Without it the phone finds the Mac on the same Wi-Fi.
- Optional: **Xcode** and a simulator, for before-and-after screenshots of
  the iOS apps you work on.
- Optional: **ffmpeg** (`brew install ffmpeg`), so a video sent from the
  phone, a screen recording say, reaches Claude as sheets of its frames.

## Install

```bash
npm install -g vibemachine-daemon
vibemachine setup
```

`setup` writes your settings to `~/Library/Application Support/VibeMachine/.env`,
installs a LaunchAgent so the daemon starts at login, fronts it with
Tailscale Serve when Tailscale is connected (or serves the Wi-Fi when it
isn't), and prints a QR code. Open Vibe Machine on the phone and scan it, or
point the iPhone's Camera at it.

Tailscale on the Mac but not on the iPhone? A tailnet address is one the
phone can't reach. `setup` notices when no iPhone is on your tailnet and
serves the Wi-Fi as well, with the Wi-Fi address in the code; `vibemachine
setup --wifi` asks for that outright.

```bash
vibemachine doctor      # checks everything the phone needs; each ✗ comes with a fix
vibemachine pair        # a fresh pairing code, if the first one expired
vibemachine update      # check npm for a newer release and restart when idle
vibemachine uninstall   # removes the LaunchAgent; --purge removes the data too
vibemachine help        # every command, including sessions, stats and allow/deny from the terminal
```

For [0.3.2](https://github.com/pnlazzaro-png/vibemachine-daemon/releases/tag/v0.3.2) specifically, use this verified GitHub download.
It checks the release before passing the local file to npm.

```sh
(
cd "$(mktemp -d)" &&
curl -fLsS -o vm.tgz https://github.com/pnlazzaro-png/vibemachine-daemon/releases/download/v0.3.2/vibemachine-daemon-0.3.2.tgz &&
echo "5d4464c6cb5dcf79c458632504a0d1ff09ff0bcc0d565346361abd55d1497b3e  vm.tgz" | shasum -a 256 -c - &&
npm install -g ./vm.tgz
)
```

On an existing npm installation, follow the block with
`vibemachine restart --when-idle`. From 0.3.2, `vibemachine update` keeps
the installed package if npm is still on an older version.

### From source

```bash
git clone https://github.com/pnlazzaro-png/vibemachine-daemon.git
cd vibemachine-daemon
scripts/install-launchd.sh   # npm install, build, then `vibemachine setup`
```

A clone updates itself with `git pull` when you run `bin/vibemachine update`,
and also has `bin/vm`, the same command run from the TypeScript source.
`npm test` runs the tests.

## How it reaches the phone

- **On the same Wi-Fi:** HTTPS on port 3006 at the Mac's Bonjour name
  (`<name>.local`), under a certificate made on your Mac. The QR code
  carries its fingerprint and the app accepts that certificate and no other.
- **Away from home:** your tailnet, through `tailscale serve`.
- Every request after pairing is signed by a key the phone made in its
  Secure Enclave and enrolled with the pairing code. Ten wrong codes from
  one address lock pairing for ten minutes.

The daemon listens on `127.0.0.1:3005` on the Mac itself.

## Pushes

Notifications and the turn's Live Activity need Apple's push service. A
daemon without an APNs key of its own sends them through the Vibe Machine
push relay (`PUSH_RELAY`), which adds Apple's signature and forwards each
one immediately. The relay receives the push token and payload, which can
include a session title, command, permission request or Live Activity details.
`vibemachine doctor` says which way yours go.

The relay is at `https://vibemachine-relay.fly.dev`, and a daemon uses it
with nothing to set (from 0.1.6; `vibemachine update` on an older one).
To send no pushes at all, put `PUSH_RELAY=off` in
the `.env`: prompts and turn ends then show only while the app is open, and
there is no Live Activity. `PUSH_RELAY=<address>` uses a relay of your own
(`npm run relay`, with your own APNs key).

The relay uses device and network identifiers for limits and Apple's delivery
status to avoid repeated invalid pushes. Successful tokens have a 30-day
window, rejected ones an hour, and rate limits a minute. Version 0.3.0 of the
relay indexes these in-memory records with HMAC-SHA256 using a new random key
per cache on each start. Older versions used the original identifiers. The
relay code does not log the token or message. Updating a Mac daemon does
not update a separately hosted relay.

## What it keeps, and where

Everything lives in `~/Library/Application Support/VibeMachine`, readable
only by you: the sessions and their streams (SQLite), screenshots,
attachments sent from the phone, the Mac's keys and the logs. Streaming
fragments go after a day, attachments and crash reports after thirty days,
and logs roll at 10 MB. Screenshots Claude reads are kept as pictures, not
as bytes in the stream, and the database gives its free space back between
turns. The Stats page reads the usage figures in every
Claude Code transcript on the Mac (`~/.claude/projects`) and Codex's session
files (`~/.codex/sessions`), from the terminal, the desktop app and Vibe
Machine alike, plus the turns this daemon runs through Gemini; those
figures stay on the Mac and the phone. The daemon saves the last reported
Codex plan windows and the time of that reading. It does not contact your
provider to refresh them.

Version 0.3.2 (API 9) builds a search index of retained Vibe Machine
prompts and replies, including archived conversations, in the same local
database. It builds in batches and resumes after a restart. On a compatible
phone, search by keyword or put a phrase in double quotes to find it in order.
Results can be incomplete while the first index is building.

When upgrading from 0.2.0, the daemon makes an owner-only copy of the old
database, `vibemachine.sqlite.before-v7`, before changing its structure.
If it cannot finish the copy, the upgrade stops and leaves any earlier
backup in place. For a full backup, include the rest of the data folder.
The database copy alone does not contain your attachment or screenshot files.

## Settings

The `.env` file (copied from `.env.example` by `setup`) has comments on
each. The ones people change:

| Setting | What it does |
|---|---|
| `PROJECTS_DIR` | The folder whose repos the phone can start a session in. Sessions can't start anywhere else, but for `MAC_DIR`. |
| `MAC_DIR` | Where a session with no repo runs: a chat, or a task about the Mac itself. The phone lists it first, named after the folder (`Mac` in `DATA_DIR` unless set). The agent asks before it touches anything outside it, as in a repo. |
| `PERMISSION_MODE` | The mode new sessions start in. `default` sends every permission prompt to the phone. |
| `DEFAULT_MODEL` | Empty for Claude Code's own default. |
| `IDLE_MINUTES` | An idle session's process stops after this long; the next prompt resumes it. |
| `LAN`, `LAN_PORT` | The Wi-Fi listener. `setup` turns it on when Tailscale isn't serving, or serves a tailnet with no iPhone on it. |
| `CLAUDE_BIN` | Where `claude` is, if the daemon can't find it. |
| `CODEX_ACP_BIN` | Path to a pre-installed `codex-acp` adapter; otherwise Codex runs via `npx -y @agentclientprotocol/codex-acp@2.16.1`. |
| `CODEX_PATH` | Override the Codex runtime. Defaults to the daemon’s pinned Codex CLI dependency, so model availability does not depend on the adapter’s bundled version. |
| `AGY_BIN` | Where `agy` (Google's Antigravity CLI) is, if not in `~/.local/bin` or on PATH. |
| `ANTHROPIC_API_KEY` | Bill Claude Code sessions to an API key instead of your sign-in. |

## Screenshots of your iOS app

Add a `.vibemachine.json` at a project's root and the daemon installs each
new build in the simulator, opens the screens you name with their launch
arguments, and shows before and after in the app's right pane:

```json
{
  "preview": {
    "simulator": "iPhone 17 Pro",
    "bundle_id": "com.example.app",
    "app": "build/DerivedData/Build/Products/Debug-iphonesimulator/App.app",
    "settle_ms": 3000,
    "screens": [
      { "name": "Home", "args": [] },
      { "name": "Settings", "args": ["-openSettings", "YES"] }
    ],
    "web": "http://localhost:5173"
  }
}
```

`web` shows a live page in the pane instead, or as well.

### The simulator, live

Switch the preview pane to **Live** and the daemon streams the booted iOS
simulator's screen to your phone and forwards taps, drags, Home, rotation and
fold/unfold back to it. The first time it runs (or when you run
`vibemachine doctor`), the daemon compiles two small Objective-C helpers from
`native/` (`vm-live.m` and `vm-touch.m`) using Xcode's command line tools.
Because they use Xcode's private simulator interfaces, a future Xcode update
can break them; if they can't build or stop answering, Live says so and the
before-and-after screenshots carry on.

## Team sessions and model settings

The iPhone app requires API 7 or later for Team. Pick a Git project with a commit,
choose two signed-in agents and type one assignment. Both providers receive the
task and can use your plan allowance. The lead takes your model and effort
settings. The partner starts with its own defaults.

* **Build & review** starts the lead on a new branch. If it finishes successfully
  with changes, the reviewer reads the changes, can fix them and leaves a verdict
  in the same checkout. The daemon waits for the lead's queued follow-ups first.
* **Compare** runs both agents independently, each on a branch cut from the same
  commit. Their sessions and branches stay separate through review, including
  when one returns only a text answer.

Team runs start immediately. They default to Ask and offer Safe as an explicit
choice. On API 8 or later, **Start on no ask** in the phone’s Settings
overrides that choice for both agents, including a reviewer. With this setting
enabled, new tasks queued from the phone also run without approval, even
if the phone goes offline. Turning it off leaves existing tasks unchanged.

Your main checkout's uncommitted edits stay there. The daemon never
merges or pushes a team branch. After a keep or discard, the session is read-only.

The app lists the models and effort levels your Mac offers. For Codex, choose
GPT-6.3 Astra and Persistent for a long task if both appear in the Mac’s
catalog. Persistent can consume substantially more usage. Choose it for an
immediate session or Team lead. Queued work uses defaults. Gemini’s levels
also vary by model. Some have no effort menu.
If the Codex or Gemini adapter cannot confirm your chosen model or effort,
the prompt stays unsent. Follow-ups sent during a Codex or Gemini turn wait
on the Mac. Stopping the turn cancels them. They do not survive a daemon restart.

From a terminal in your project, check the reported model IDs first. The run
commands below start real sessions using your own accounts.

```sh
vibemachine models codex
vibemachine models gemini
vibemachine models claude
vibemachine new --agent codex --model gpt-6.3-astra --effort persistent . "Investigate the flaky UI tests"
vibemachine team compare codex claude . "Assess the migration and recommend a rollout"
vibemachine team review codex gemini --model gpt-6.3-astra --effort persistent . "Add a regression test and fix the retry bug"
```

Put options before the project folder. Use `--may safe` to allow the queue’s
limited set of edits and commands. The CLI prints a team ID before launch. If
the connection drops, repeat the command with `--id <that-uuid>` before the
folder to recover the same run. Use `vibemachine tasks` to check both branches.

## The queue and autopilot

A project can have a queue of tasks, written on the phone (the Fleet's board) or with
`vibemachine queue <repo> "<task>"`. A task that is started gets a **git worktree of its own, on a
branch of its own** cut from the project's HEAD, under
`<PROJECTS_DIR>/.vibemachine-worktrees/<project>/<task>`, and a session to do it there. The
project's own checkout is not touched, so tasks and your own sessions don't write over each other.
When the session's turn ends, whatever it left uncommitted is committed on that branch and the
task waits for review with the change in a line. **Keep** removes the worktree and leaves the
branch for you to merge; **Discard** removes both. The daemon never merges or pushes.

**Autopilot** (`vibemachine autopilot on`, or the AUTO key on the phone) starts queued tasks by
itself, oldest first. It is off until you switch it on, starts nothing that isn't in a queue, runs
one task at a time unless told more (`max=2`), and holds back a share of the agent's five-hour
window for you (`reserve=0.3`: it starts nothing once the window is 70% used) and of its week
(`week=0.2`). It can be kept to hours of the day on the Mac's clock (`hours=22-7` for overnight,
`hours=any` to lift it) and to a number of tasks started a day (`daily=5`; `daily=0` for no
number). While it holds back it says why, on the phone and in `vibemachine autopilot`.

**A project's rules** (`vibemachine rule <repo> auto agent=codex review=claude`, or the rules key
by its name on the phone): autopilot starts a project's tasks only once the project is switched to
`auto`; `agent=` says who takes a task nobody was named for; `review=` names an agent that looks
each task's work over before you do. A reviewed task is handed on when its turn ends with changes:
a second session in the same worktree reads the diff, fixes what it must, and leaves a verdict
you see beside the change. With `fallback` on (the default; `vibemachine autopilot nofallback`
turns it off), a task for any agent goes to the next agent ready when the first is at its reserve.

**What a task may do unasked** (`vibemachine queue --may ask|safe|free …`). Explicit `ask` uses
the agent’s normal permission checks, overriding a daemon configured to bypass prompts.
`safe` lets its agent edit files and run tests, builds and local git as single
plain commands (anything piped, chained or redirected, and any other command, still asks);
`free` never asks. `safe` is not a sandbox: tests run the project's own code. A task that doesn't
say follows `autopilot ask|noask`.

`vibemachine tasks` also says what came up for review, failed or changed nothing since you last
looked; `vibemachine tasks seen` starts that again.

Tasks with no explicit permissions use the Mac's usual permission mode unless
you turn on `vibemachine autopilot noask`. Each agent runs under your sign-in.
Tasks and reviews count toward your plan limits. Check your provider's terms
before leaving tasks unattended. You are responsible for the commands they run.

## Security notes

The daemon runs whichever coding agent you choose (Claude Code, Codex or
Gemini) as you, in your repos, with the permission mode you choose; the
phone can switch a session's mode, including to **No ask** (`bypassPermissions`).
The queue's `noask` setting applies only to tasks with no explicit permissions.
A Git worktree keeps changes on a separate branch. Commands can still affect
files elsewhere on your Mac. In No ask mode the daemon automatically approves
every tool permission request Codex and Gemini send. If you use Codex without
`CODEX_ACP_BIN`, the daemon starts the pinned `@agentclientprotocol/codex-acp`
adapter via `npx -y`. Anything else running as your user on the Mac could reach
the daemon on loopback and use the `vibemachine` command's own key, the same
way it could run `claude` itself. Pair only phones you own, and forget a
phone you no longer have (Settings in the app, or `vibemachine devices` and
`vibemachine forget <id>`).

Only start sessions in repos you trust (and only select trusted repos on the
New session sheet, which asks Claude Code in that folder for its slash commands).
In a terminal, Claude Code asks whether you trust a folder the first time you
open it there. Started from the phone it runs without a terminal and that
question is skipped (its own help says of this mode: "Only use this in
directories you trust"). So a repo's own Claude Code settings take effect with
nobody asked: the hooks in its `.claude/settings.json` run, and the MCP servers
in its `.mcp.json` are started, as soon as a session or catalog lookup begins
there, before any prompt reaches the phone. Its allow rules are the exception: Claude Code ignores them until
you have opened that folder with `claude` in a terminal and accepted the
trust question once, and from then on a command they cover runs without
asking the phone. (Checked with Claude Code 2.1.321.) Read those two files
in a repo you didn't write before you start a session in it.

The daemon itself trusts a repo in one more way: when a turn builds an
iPhone app in it (one named in its `.vibemachine.json`, or an `.app` found
under a `*-iphonesimulator` products folder), it installs that app in the
Simulator and opens it to take the before-and-after screenshots.

## Support

https://getvibemachine.com/support, or support@getvibemachine.com. Include
`vibemachine doctor`'s output.

## Licence

MIT. See `LICENSE`.
