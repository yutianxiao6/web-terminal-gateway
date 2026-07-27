# Web Terminal Gateway

A browser-based PTY gateway for interactive terminal programs. It includes
profiles for the Codex CLI and a normal Linux shell, while the shell profile can
be pointed at another interactive command.

Keyboard input, ANSI output, process execution, terminal resizing, and session
reconnection are transported over ordinary HTTP/HTTPS long polling. This makes
the gateway practical behind common reverse proxies without requiring a
WebSocket-specific deployment.

## Features

- Real PTY sessions powered by `node-pty` and rendered with xterm.js.
- Codex CLI and Linux shell profiles available from the same browser UI.
- Configurable executable, arguments, labels, and starting workspace.
- Multiple live sessions that survive browser refreshes and temporary
  disconnections.
- Server-side terminal snapshots that restore the current screen without
  replaying and duplicating the entire output stream on every session switch.
- Single-controller coordination when the same PTY is open in multiple
  browsers; viewers remain synchronized while only one browser sends input and
  resize actions at a time.
- A mobile composer that works with third-party IMEs before submitting text to
  the PTY.
- An explicit workspace boundary enforced by `ALLOWED_WORKSPACE_ROOT`.
- Bearer-token authentication for every terminal API request.
- Loopback-only listener by default.

## Security warning

This application exposes a real server-side terminal. An authenticated user can
run commands with the gateway service account's permissions.

Keep the service bound to `127.0.0.1`, use a long random `WEB_AUTH_TOKEN`, run it
as a dedicated least-privileged user, restrict `ALLOWED_WORKSPACE_ROOT`, and
place it behind HTTPS plus an additional reverse-proxy authentication layer.
See [SECURITY.md](SECURITY.md) before exposing it to a network.

## Requirements

- Linux with Node.js 18 or newer.
- A compiler toolchain for the `node-pty` native module during installation.
- The Codex CLI installed and authenticated only when using the Codex profile.

## Quick start

```bash
git clone https://github.com/yutianxiao6/web-terminal-gateway.git
cd web-terminal-gateway
npm ci

WEB_AUTH_TOKEN="$(openssl rand -hex 32)" \
DEFAULT_WORKSPACE=/srv/projects \
ALLOWED_WORKSPACE_ROOT=/srv/projects \
TERMINAL_MODE=shell \
HOST=127.0.0.1 \
npm start
```

Open `http://127.0.0.1:8787/?token=YOUR_TOKEN`. The UI stores the token locally,
removes it from the address bar, and sends it in the `Authorization` header for
later API requests.

## Terminal profiles

### Codex CLI

```bash
WEB_AUTH_TOKEN="$(openssl rand -hex 32)" \
DEFAULT_WORKSPACE=/srv/projects \
ALLOWED_WORKSPACE_ROOT=/srv/projects \
TERMINAL_MODE=codex \
CODEX_HOME="$HOME/.codex" \
HOST=127.0.0.1 \
npm start
```

The gateway appends `--cd WORKSPACE` when it starts the Codex profile. An
optional, conservative Codex configuration is provided in
`codex-config.example.toml`. Keep real credentials and the populated Codex home
directory outside the repository.

### Linux shell

```bash
TERMINAL_MODE=shell
TERMINAL_LABEL="Linux terminal"
TERMINAL_BIN=bash
TERMINAL_ARGS='["-l"]'
```

### Another terminal program

The shell profile can launch another interactive command without changing the
gateway code:

```bash
TERMINAL_MODE=shell
TERMINAL_LABEL="Python REPL"
TERMINAL_BIN=python3
TERMINAL_ARGS='["-i"]'
```

Only expose commands that are safe for the permissions and workspace available
to the service account.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | HTTP listener address. |
| `PORT` | `8787` | HTTP listener port. |
| `WEB_AUTH_TOKEN` | empty | Shared token required by terminal API endpoints. Set this outside local-only development. |
| `DEFAULT_WORKSPACE` | parent of the app | Initially selected workspace. |
| `ALLOWED_WORKSPACE_ROOT` | `DEFAULT_WORKSPACE` | Directory boundary for selectable workspaces. |
| `TERMINAL_MODE` | `codex` | Default profile: `codex` or `shell`. |
| `TERMINAL_LABEL` | mode-based | Label displayed by the browser UI. |
| `TERMINAL_BIN` | `codex` or `$SHELL` | Executable used by the default profile. |
| `TERMINAL_ARGS` | `[]` | JSON array of arguments for the default profile. |
| `CODEX_HOME` | unset | Optional Codex configuration directory inherited by the Codex process. |
| `CODEX_BIN`, `CODEX_ARGS`, `CODEX_LABEL` | profile defaults | Codex-profile overrides. |
| `SHELL_BIN`, `SHELL_ARGS`, `SHELL_LABEL` | profile defaults | Shell-profile overrides. |
| `MAX_TERMINAL_SESSIONS` | `8` | Maximum number of simultaneously running PTY processes. |
| `POLL_TIMEOUT_MS` | `25000` | Long-poll timeout. |
| `MAX_SESSION_EVENTS` | `10000` | Per-session output event retention cap. |
| `MAX_SESSION_EVENT_BYTES` | `8388608` | Per-session retained event byte cap; lagging clients automatically restore a snapshot. |
| `CLOSED_SESSION_RETENTION_MS` | `60000` | Closed-session replay retention. |
| `TERMINAL_SCROLLBACK` | `5000` | Lines retained in each server-side terminal snapshot. |
| `INPUT_MAX_BYTES` | `65536` | Maximum bytes in one input action. |
| `JSON_MAX_BYTES` | `1048576` | Maximum JSON request body size. |

Refreshing or closing the page does not terminate a PTY process. Use **Close
session** in the UI to end it.

When multiple browsers open the same session, the most recently selected or
explicitly claimed browser becomes the input controller. Merely opening a new
tab does not steal control. Other browsers continue receiving output in
read-only mode and can take control from the toolbar or by clicking the
terminal. Each tab remembers its own selected session, so separate tabs can
control separate sessions concurrently.

## systemd

`web-terminal-gateway.service` is a deployment template. Copy the application to
`/opt/web-terminal-gateway`, put untracked environment values in
`/etc/web-terminal-gateway.env`, and edit the service user before enabling it.
Do not copy a populated `.env` or Codex home directory into the repository.

## Test

```bash
npm test
```

The smoke test starts the backend with a fake CLI and verifies PTY startup,
incremental output, input, resize handling, process exit, and shell command
execution over HTTP polling.

An optional browser-level regression test covers session switching, concurrent
tabs on separate sessions, multi-browser input control, event-cache snapshot
recovery, and the mobile IME composer:

```bash
CHROME_BIN=/usr/bin/google-chrome npm run test:browser
```
