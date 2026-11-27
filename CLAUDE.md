# CX Deck (cxdeck)

Stream Deck plugin, plugin UUID `com.cx.herdr`, shown in the app as **CX Deck**. It shows which
agent sessions need Chris and brings one forward on press, plus Zen link keys. The README
has the user-facing behaviour and the mechanics of each source; read it first.

## Sources of "waiting"

| Source | Signal | Press does |
|---|---|---|
| Herdr panes | `~/.config/herdr/herdr.sock` (push via `events.subscribe` + 5 s poll) | `agent.focus`, then raise the Ghostty tab named `Herdr` |
| QuickAsk chats | `~/Library/Application Support/QuickAsk/status.json` (written by `~/Projects/quickask` `StatusFeed.swift`) | `open quickask://chat/<id>` |
| Claude Code in plain Ghostty tabs | `~/.local/state/cx-deck/claude/*.json`, written by `~/.claude/hooks/cx-deck-state.sh` | focus that tab (marker-title match) |
| T3 Code threads | `~/.t3/userdata/statev2.sqlite`, read-only via `node:sqlite` (`src/t3.ts`): pending runtime request = blocked, latest run finished after `lastVisitedAt` = done | `open t3code://threads/<environment-id>/<thread-id>` |
| T3 threads on another Mac | hosts in `~/.config/cx-deck/t3-remotes.json`; same query over SSH via the `sqlite3` CLI (`RemoteT3Watcher`, `src/t3.ts`). Key is `t3:<env-id>/<thread-id>` | same link with *that* Mac's environment id; the local T3 app routes it |

Each source merges in `src/hub.ts`; ordering and the blocked/done mapping are pure
functions in `src/waiting.ts` (unit-tested).

## "On you" (its own key `com.cx.herdr.onyou` and dial `com.cx.herdr.onyoudial`)

The second layer: turns Chris has **seen but not answered** that still leave him a next
step. Never merged into the waiting list. `src/on-you.ts`:

- A Claude turn qualifies once it is `done`, seen (plain tab: the deck saw it in front;
  Herdr pane: Herdr no longer says `done`) and untouched for 10 minutes. Only then is it
  judged, once, by **Claude Haiku via `claude -p`** (no tools, no MCP, hooks off, no
  session saved, cwd = tmp). **Never Jev or any third party**: Chris ruled TypeSafe out
  on 2026-10-24 (no published retention period). Verdicts and dismissals are cached per
  turn in `~/Library/Caches/com.cx.deck/on-you.json`.
- The hook keeps the last prompt and the trimmed last answer for this, **except under
  `~/clients`** (state only). It also records Herdr panes now (`herdr_pane`); the
  plain-tab watcher must skip those, or every Herdr pane shows twice and its press fails.
- QuickAsk chats come from QuickAsk's own ring (`still-on-you` in status.json), not re-judged.
- T3 threads come from T3's own settled mark (`t3StillOnYou`): seen, latest run finished,
  not settled. Unseen ones are on the waiting list instead, so a thread is never in both.
  "Settled" means **the thread or any thread it was forked from** has `settledOverride:
  "settled"`: T3 files forks under their parent, so settling a root hides the whole family
  in its sidebar while the forks' own field stays null (`settled_family` CTE in `src/t3.ts`).
  Applies to done and On you; a blocked fork still shows.
- **Snoozed** hides a thread while the snooze runs *and* after it wakes (T3's "Woke"),
  until a run finishes or a question arrives after `snoozedAt`. **Delegated** threads
  (`delegatedFrom` set: an agent, often on the other Mac, started them) are subagents: hidden
  unless blocked on a question.
- Key: press focuses the one shown, hold (≥600 ms) dismisses it until the session's next
  turn. Dial: rotate, press/tap focuses the one shown, long-touch dismisses it.
- Several keys and dials on one device never repeat a session: keys place first (reading
  order, `src/actions/on-you.ts`) and publish what they hold in `src/on-you-claims.ts`;
  dials skip those and each other (`src/spread.ts`).

## Things that bite

- **T3's database is T3's, not ours**: open it `readOnly` and never write. Its schema
  belongs to an app in beta, so a T3 update can rename columns; the watcher then logs
  `T3 read failed` and shows no T3 threads. Fix the query in `src/t3.ts`, not around it.
  T3's Claude runs without a tty, so the cx-deck hook never records T3 sessions, by design.
- **A stale Stream Deck app breaks every child process's system lookups.** After a week
  up, the plugin's `open` (T3 links) failed and `ssh` said `No user exists for uid 501`
  (`id` printed no username), while the same commands worked from a terminal. Restarting
  the plugin doesn't help; quitting and relaunching the Stream Deck app does. Press logs
  now carry the `open` error text.
- **The remote T3 query must stay one SQL statement with one `?`**: `remoteSql()` inlines
  the window start by replacing `> ?`, and `test/t3.test.ts` checks the CLI result equals
  the local reader's.
- **SSH control sockets live in `/tmp`, not `os.tmpdir()`**: the per-user temp path pushes
  the socket path past macOS's 104-byte limit and ssh refuses to start.
- **Developer mode is required**: run `npx streamdeck dev` once, or `streamdeck restart` is
  a silent no-op. A new action or a manifest rename shows only after restarting the
  Stream Deck app itself.
- **Node's type stripping (tests) can't resolve extensionless relative imports at
  runtime**: a file imported by a test must not runtime-import a sibling (`import type`
  is fine). Rollup bundles fine either way. No TS parameter properties either.
- **Ghostty AppleScript**: inside `tell application "Ghostty"`, `tab` is Ghostty's tab
  class, not a tab character; build separators outside the tell block. The tab's `name`
  is the title Chris sees; a terminal's `name` is often just its working directory.
- **Two Ghostty processes** are normal (voice-lab's `transcript` runs `ghostty -e …`).
  AppleScript-by-name reaches one, JXA (by name *or* pid) the other, and neither can be
  pinned to a pid. `src/claude-term.ts` searches both and raises the owning process
  through System Events by pid. Don't "simplify" this back to one route.
- **`HERDR_ENV=1` leaks into plain tabs** of a Ghostty launched from a Herdr pane, so the
  hook decides "inside Herdr" from the process tree (a `herdr` above `claude`), never
  from the env.
- **A failed tab match backs off 5 min** (a press still retries). Without it the plugin
  retitles that tab every poll, which shows as a flickering title.
- **Key SVGs take exactly one `font-family`.** Stream Deck's renderer ignores a
  comma-separated list entirely (it drew a default sans, not even the fallback), so
  `src/render.ts` names `JetBrains Mono` alone (QuickAsk's font, installed system-wide).
  Check a font change on the real deck, zoomed, not in Chrome: Chrome renders lists fine.
- **Presses dead, plugin log silent = check the hardware first.** After the Mac wakes, the
  Stream Deck + can wedge: `~/Library/Logs/ElgatoStreamDeck/StreamDeck.log` shows `Read FW
  version: FAILED` / `device purged`, or every `Set…` command `FAILED`. Restarting the app
  doesn't clear it; unplugging and replugging the deck does. No plugin change needed.
- **Zen links never fall back to a plain open.** Daemon down, console host or no route =
  alert. A wrong container is an incident (wrong logins), not a degraded success.
- Tests use placeholder domains and containers, never Chris's real routes or tabs
  (`test/zen-routes.test.ts`); the live routes file is read at runtime only.

## Outside this repo

- `~/.claude/hooks/cx-deck-state.sh` + `~/.claude/hooks/tests/test-cx-deck-state.sh`,
  registered in `~/.claude/settings.json` (all tracked by `cxcfg`). The hook runs in
  every Claude session: it must stay fast (PostToolUse exits in bash unless the session
  is marked needs-you) and always exit 0. Re-run its test after any edit.
- `~/.config/zen-mcp/containers.json` holds the container routes the Zen link's *Auto*
  uses (owned by zen-mcp; `x.com → Geek` was added for this plugin).
- `~/Projects/quickask` owns `status.json` and the `quickask://` URL scheme.

## Verify

`npm test`, `npm run build`, `npx streamdeck restart com.cx.herdr`, then a real press:
logs in `com.cx.herdr.sdPlugin/logs/` print one line per press (`focused …: ok|failed`).
Screenshot the deck with `screencapture -l <Stream Deck window id>`.
