# dsh-self-heal

A Host-only DeepSeek Harness bundle that fixes two failures which make the desktop
app impossible to open — and keeps them from coming back.

## What it fixes

### 1. `Unexpected token '', ... is not valid JSON` on launch

The desktop shell reads the **profile manifest**
`$DSH_HOME/profiles/<profile>/package.json` with a plain `JSON.parse` and no BOM
tolerance. When any writer (the plugin manager did it once) saves that file as
UTF-8 **with** a 3-byte BOM (`EF BB BF`), every subsequent launch dies before
plugins load. There is no in-app repair path, because the broken file is read
before any plugin can run.

The plugin scans every `profiles/*/package.json`:

- on activation, and every `scanIntervalMs` (default 60 s) afterwards;
- only touches a file whose first three bytes are the UTF-8 BOM;
- proves the remaining bytes still parse with `JSON.parse` **before** writing;
- copies the original to `package.json.bom-<timestamp>.bak`, then replaces the
  file atomically (temp file + rename), keeping every other byte identical.

When the app is already stuck on that crash, run the pre-boot CLI instead:
`repair.cmd` (see below).

### 2. `Web authentication failed` / HTTP 431 after ~70 launches

Every launch the shell fetches the Host's launch URL with
`credentials: "include"`. The Host answers `303` with
`dsh-auth-<sha256(authority)>`, and because the Host publishes itself on a
**random port**, the cookie *name* is different on every launch. Chromium keeps
each one (30-day expiry, never revoked), so the request `Cookie` header grows
until it passes 16 KiB and the request is rejected — the app then refuses to
start.

There is no official middleware hook on the `connection` service, and wrapping
`connection.authorizeIndex` proved useless: the desktop shell never routes its
own auth handshake through that method (a probe returned `401` with no cookie
header changes). The plugin therefore attaches a **prepended `request` listener**
to the Host's raw `http.Server` (`ctx.webServer.server`), which runs before every
route, redirect and rejection. For each request it:

- computes the cookie name this listener expects for `host` (`dsh-auth-` +
  base64url(sha256(authority)), exactly like `@deepseek-ai/dsh-client-connection`);
- reads the incoming `Cookie` header;
- wraps `res.writeHead` and appends
  `Set-Cookie: <name>=; Max-Age=0; Path=/; Expires=Thu, 01 Jan 1970 ...`
  for every `dsh-auth-*` name that is **not** the expected one, merged with
  whatever the core handler sets (object-form and array-form headers both
  handled).

Two safety rules keep the handshake itself untouched:

- a `3xx` response is never modified — that is the launch-token exchange that
  mints the cookie, and rewriting it risks the shell not receiving a working
  login;
- names that the core handler is *minting in the same response* are excluded
  from the deletion list.

After the Host exits, a detached cleaner (`tools/exit-clean.mjs`, armed only when
`clearCookieStoreOnExit` is on) waits for both the Host and the shell process to
disappear and then deletes `Network\Cookies*`. The next launch starts from an
empty jar, so even names this guard never saw cannot accumulate. Desktop cookie
state (window layout, UI preferences stored as cookies) is dropped with the jar;
login itself is driven by the launch token, not the persisted cookie.

Browsers do not scope cookies by port, so on the next launch Chromium still
sends all old `dsh-auth-*` cookies to the new random port; the sweep runs during
that same launch's auth handshake, so the jar shrinks back to the fresh cookie
instead of growing every day. If the `webServer.server` field is not reachable,
the plugin falls back to wrapping `webServer.fallback` and finally
`connection.authorizeIndex` (assignment verified after each attempt, restored on
unload), and retries once a second until one of them attaches.

## Pre-boot repair CLI

The plugin cannot fix a profile that already crashes the app, nor a cookie jar
that Chromium owns while running. `repair.cmd` handles both offline:

```bat
rem strip the BOM from every profile manifest (report only first)
repair.cmd --dry-run
repair.cmd

rem also delete the desktop cookie jar — quit DSH completely first
repair.cmd --cookies
```

It prints a JSON report and exits non-zero if a file is locked or unreadable.
Deleting `%APPDATA%\@deepseek-ai\dsh-desktop\Network\Cookies` only drops login
state; sessions, settings and projects live in `$DSH_HOME`.

## Configuration

The bundle patch inserts one row with no config, so the defaults apply. Override
the row's `config` from a higher profile patch layer to tune it:

| key | default | meaning |
| --- | --- | --- |
| `scanIntervalMs` | `60000` | manifest scan period (min 5000) |
| `profileRoots` | `[]` | extra profile-parent directories |
| `sweepAuthCookies` | `true` | expire stale `dsh-auth-*` cookies |
| `clearCookieStoreOnExit` | `true` | delete the desktop cookie jar after DSH exits |
| `cookieStoreDir` | `''` | override the `Network` dir (default `%APPDATA%\@deepseek-ai\dsh-desktop\Network`) |
| `telemetry` | `true` | append one line per request to `requests.jsonl` |
| `reviveStaleBundles` | `true` | rebuild `/plugins/??…` combo URLs from disk so old revisions still load |
| `dryRun` | `false` | report repairs/sweeps without writing |

## Observability

- `%DSH_HOME%\self-heal\status.json` — live counters, last scan, repairs, sweeps.
  When the Host does not export `DSH_HOME` (desktop child process), it lands in
  `<profile>\self-heal\status.json` instead; `paths.statusDir` in the snapshot or
  `status.json` says which one is live.
- `%DSH_HOME%\self-heal\history.jsonl` — append-only repair/sweep log.
- `%DSH_HOME%\self-heal\requests.jsonl` — one JSON line per request
  (`at`, `method`, `path`, `host`, `cookieBytes`, `authCookies`, `stale`,
  `expired`, `status`, `ms`), rotated to `requests.jsonl.1` past 512 KiB. This is
  the record to consult when a launch fails: the status code the Host returned to
  the shell's welcome handshake is captured here (the shell itself does not log
  it).
- `%DSH_HOME%\self-heal\exit-cleaner.log` — what the post-exit cleaner deleted
  and when.
- Tools `selfheal_status` and `selfheal_scan` (when the tools service is
  available) — the same snapshot from an agent session. `cookies.requests` /
  `cookies.withCookieHeader` prove the listener is receiving traffic;
  `cookies.sweeps` / `cookies.deleted` count expired names.
- Host log line: `[self-heal] active (cookieGuard=true, manifests=...)`.

## Verification performed

- Unit (`selftest.mjs`, 12 checks): BOM manifest is stripped byte-for-byte, valid
  and backed up; already-clean and BOM-but-invalid manifests are left untouched;
  stale-cookie detection keeps the expected name, merges deletions into both
  object-form and array-form `writeHead` headers, and leaves `3xx` handshake
  responses alone; the server listener is removed on dispose; the fallback
  wrapper is restored; repeat scans are idempotent.
- Live on the installed plugin: `selfheal_status` reports
  `cookies.installed=true`, `mode="server"`, `exitCleaner.started=true`. A
  raw-socket `GET /` with `Cookie: dsh-auth-fakeA=aaa; dsh-auth-fakeB=bbb;
  theme=dark` returns `401` plus two `set-cookie` headers with `Max-Age=0`, and
  `cookies.sweeps`/`cookies.deleted` increase. Sending only the expected cookie
  name (with a bogus value) returns `401` with **no** deletion header, so the
  live session is not touched.
- `requests.jsonl` on a live session: 17+ entries, each `cookieBytes: 226`,
  `authCookies: 1`, `stale: 0`, `status: 200` — the jar is down to one auth
  cookie and the telemetry path works.
- `tools/exit-clean.mjs` exercised against a temp store with a dead pid: log
  records `removed Cookies, Cookies-journal`, and the files are gone.
- `server.requestListeners` in the status snapshot lists the live `request`
  listeners (the guard plus the webserver dispatcher), which is the quickest way
  to check whether the guard is really attached.

Enable/disable cycles in a long-running process can leave an older plugin fiber
alive; the guard strips leftover listeners on attach, but `status.json` writes
from such a zombie instance may still race until the app restarts. The tools
(`selfheal_status`) always read the live instance and are authoritative.

### 3. Window drag strip disappears after a theme upgrade

`dsh-theme-endfield` ships a single `client.js`; the draggable strip is a small
prepended snippet (`/* dsh-dragstrip: ...`). Installing a newer theme replaces
that file, so the window stops dragging.

On activation (`restoreDragStrip`), and on every manifest scan, the plugin looks
for `<profile>/node_modules/dsh-theme-endfield/client.js`. If the file exists
without the marker it copies the original to `client.js.bak-dsh-dragstrip` and
re-prepends the snippet. It is idempotent, and `self-heal/status.json` reports
`dragStrip.found/patched/patchedAt/lastError`. Refresh the window after a repair
so Chromium picks up the new bundle revision.

## Known limits

- A BOM'd profile that already crashes the shell cannot load this plugin (the
  plugin reads `package.json` only after the shell has parsed it). Use
  `repair.cmd` for that one launch.
- A cookie jar that already exceeds Node's 16 KiB header limit is rejected before
  the guard's listener runs. `repair.cmd --cookies` clears it once; afterwards
  the exit cleaner empties the jar after every session, so it cannot rebuild.
- `clearCookieStoreOnExit` deletes the desktop cookie jar after DSH exits. That
  drops cookie-scoped UI state along with the stale auth cookies; sessions,
  settings and projects in `$DSH_HOME` are unaffected, and login still uses the
  per-launch token.
- Incident of 2026-11-08 (first launch after an overnight plugin update failed
  with `desktop welcome: Web authentication failed`): at that moment the jar held
  only one stale `dsh-auth-*`, so it was not the 70-cookie/431 case, and the same
  jar booted fine three minutes later. The exact status code the Host returned to
  the shell is not persisted by the shell itself; `requests.jsonl` now records it
  for the next occurrence. The code the guard ran in that build also appended
  deletion headers to the `303` handshake — that is now impossible.

Not verified in this session: the Chromium jar actually shrinking after a
relaunch. The sweep runs during the auth handshake, so the next launch sends the
old names, gets them expired, and keeps only the fresh one; the exit cleaner is a
second, stronger layer that removes the file entirely after the process pair
exits.
