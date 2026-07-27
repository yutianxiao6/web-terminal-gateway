"use strict";

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { URL } = require("node:url");
const pty = require("node-pty");
const { Terminal: HeadlessTerminal } = require("@xterm/headless");
const { SerializeAddon } = require("@xterm/addon-serialize");

const appRoot = __dirname;
const publicRoot = path.join(appRoot, "public");
const port = Number(process.env.PORT || 8787);
const host = process.env.HOST || "127.0.0.1";
const authToken = process.env.WEB_AUTH_TOKEN || "";
const defaultWorkspace = path.resolve(process.env.DEFAULT_WORKSPACE || path.join(appRoot, ".."));
const allowedWorkspaceRoot = path.resolve(process.env.ALLOWED_WORKSPACE_ROOT || defaultWorkspace);
const defaultTerminalMode = (process.env.TERMINAL_MODE || "codex").toLowerCase();
const terminalProfiles = createTerminalProfiles();
const ignoredWorkspaceNames = new Set(["node_modules", "dist", ".git", ".astro"]);
const maxSessionEvents = clamp(process.env.MAX_SESSION_EVENTS, 10000, 100, 100000);
const maxSessionEventBytes = clamp(process.env.MAX_SESSION_EVENT_BYTES, 8 * 1024 * 1024, 1024, 256 * 1024 * 1024);
const maxTerminalSessions = clamp(process.env.MAX_TERMINAL_SESSIONS, 8, 1, 256);
const closedSessionRetentionMs = clamp(process.env.CLOSED_SESSION_RETENTION_MS, 60000, 1000, 24 * 60 * 60 * 1000);
const pollTimeoutMs = clamp(process.env.POLL_TIMEOUT_MS, 25000, 1000, 120000);
const inputMaxBytes = clamp(process.env.INPUT_MAX_BYTES, 65536, 1024, 1024 * 1024);
const jsonMaxBytes = clamp(process.env.JSON_MAX_BYTES, 1024 * 1024, 4096, 10 * 1024 * 1024);
const terminalScrollback = clamp(process.env.TERMINAL_SCROLLBACK, 5000, 100, 100000);
const sessions = new Set();
const httpSessions = new Map();
const staticCache = new Map();
const vendorFiles = new Map([
  ["/vendor/xterm.css", path.join(appRoot, "node_modules", "@xterm", "xterm", "css", "xterm.css")],
  ["/vendor/xterm.js", path.join(appRoot, "node_modules", "@xterm", "xterm", "lib", "xterm.js")],
  ["/vendor/addon-fit.js", path.join(appRoot, "node_modules", "@xterm", "addon-fit", "lib", "addon-fit.js")]
]);

function parseArgs(value, fallback) {
  if (!value) return fallback;
  try {
    const args = JSON.parse(value);
    if (Array.isArray(args) && args.every((arg) => typeof arg === "string")) return args;
  } catch {}
  throw new Error("TERMINAL_ARGS/CODEX_CLI_ARGS must be a JSON string array");
}

function createTerminalProfiles() {
  const codexArgs = parseArgs(
    process.env.CODEX_ARGS || (defaultTerminalMode === "codex" ? process.env.TERMINAL_ARGS : process.env.CODEX_CLI_ARGS),
    []
  );
  const shellArgs = parseArgs(
    process.env.SHELL_ARGS || (defaultTerminalMode === "shell" ? process.env.TERMINAL_ARGS : ""),
    ["-l"]
  );
  return {
    codex: {
      mode: "codex",
      label: process.env.CODEX_LABEL || (defaultTerminalMode === "codex" ? process.env.TERMINAL_LABEL : "") || "Codex CLI",
      bin: process.env.CODEX_BIN || (defaultTerminalMode === "codex" ? process.env.TERMINAL_BIN : "") || "codex",
      args: codexArgs
    },
    shell: {
      mode: "shell",
      label: process.env.SHELL_LABEL || (defaultTerminalMode === "shell" ? process.env.TERMINAL_LABEL : "") || "Linux terminal",
      bin: process.env.SHELL_BIN || (defaultTerminalMode === "shell" ? process.env.TERMINAL_BIN : "") || process.env.SHELL || "bash",
      args: shellArgs
    }
  };
}

function defaultTerminalProfile() {
  return terminalProfiles[defaultTerminalMode] || terminalProfiles.codex;
}

function publicTerminalProfile(profile) {
  return { mode: profile.mode, bin: profile.bin, label: profile.label };
}

function listTerminalProfiles() {
  return Object.values(terminalProfiles).map(publicTerminalProfile);
}

function resolveTerminalProfile(mode) {
  const requestedMode = typeof mode === "string" ? mode.toLowerCase() : defaultTerminalProfile().mode;
  const profile = terminalProfiles[requestedMode];
  if (!profile) throw new Error(`Unsupported terminal mode: ${requestedMode}`);
  return profile;
}

function resolveWorkspace(value) {
  const workspace = path.resolve(value || defaultWorkspace);
  const relative = path.relative(allowedWorkspaceRoot, workspace);
  if (relative && (relative.startsWith("..") || path.isAbsolute(relative))) {
    throw new Error(`Workspace must be inside ${allowedWorkspaceRoot}`);
  }
  if (!fs.existsSync(workspace) || !fs.statSync(workspace).isDirectory()) {
    throw new Error(`Workspace directory does not exist: ${workspace}`);
  }
  return workspace;
}

async function listWorkspaces() {
  const candidates = new Set([allowedWorkspaceRoot, defaultWorkspace]);
  for (const commonPath of ["/", "/home", "/mnt", "/media", "/opt", "/srv", "/var", "/tmp"]) {
    try {
      const resolved = resolveWorkspace(commonPath);
      candidates.add(resolved);
    } catch {}
  }
  try {
    const entries = await fs.promises.readdir(allowedWorkspaceRoot, { withFileTypes: true });
    for (const workspace of entries
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith(".") && !ignoredWorkspaceNames.has(entry.name))
      .map((entry) => path.join(allowedWorkspaceRoot, entry.name))
      .sort((a, b) => a.localeCompare(b))) {
      candidates.add(workspace);
    }
  } catch {}
  return [...candidates].sort((a, b) => {
    if (a === defaultWorkspace) return -1;
    if (b === defaultWorkspace) return 1;
    return a.localeCompare(b);
  });
}

function authorized(request, url) {
  if (!authToken) return true;
  const header = request.headers.authorization || "";
  const gatewayToken =
    request.headers["x-terminal-gateway-token"] ||
    request.headers["x-codex-web-token"] ||
    "";
  return header === `Bearer ${authToken}` || gatewayToken === authToken || url.searchParams.get("token") === authToken;
}

function json(response, status, data) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  response.end(JSON.stringify(data));
}

function httpError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function requireClientId(value) {
  if (typeof value !== "string" || value.length < 8 || value.length > 128) {
    throw httpError(400, "A valid clientId is required");
  }
  return value;
}

function readJson(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    let failed = false;
    request.on("data", (chunk) => {
      if (failed) return;
      bytes += chunk.length;
      if (bytes > jsonMaxBytes) {
        failed = true;
        chunks.length = 0;
        reject(httpError(413, "request body too large"));
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      if (failed) return;
      try {
        const content = Buffer.concat(chunks, bytes).toString("utf8");
        resolve(content ? JSON.parse(content) : {});
      } catch {
        reject(httpError(400, "invalid JSON body"));
      }
    });
    request.on("error", (error) => {
      if (!failed) reject(error);
    });
  });
}

async function serveFile(response, fullPath) {
  try {
    const stat = await fs.promises.stat(fullPath);
    let cached = staticCache.get(fullPath);
    if (!cached || cached.mtimeMs !== stat.mtimeMs || cached.size !== stat.size) {
      cached = {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        content: await fs.promises.readFile(fullPath)
      };
      staticCache.set(fullPath, cached);
    }
    const type = {
      ".css": "text/css",
      ".html": "text/html",
      ".js": "text/javascript",
      ".svg": "image/svg+xml"
    }[path.extname(fullPath)] || "application/octet-stream";
    response.writeHead(200, {
      "Content-Type": `${type}; charset=utf-8`,
      "Cache-Control": type === "text/html" ? "no-store" : "public, max-age=60"
    });
    response.end(cached.content);
  } catch {
    json(response, 404, { error: "not found" });
  }
}

function serveStatic(response, pathname) {
  if (vendorFiles.has(pathname)) return serveFile(response, vendorFiles.get(pathname));
  const file = pathname === "/" ? "index.html" : pathname.slice(1);
  const fullPath = path.resolve(publicRoot, file);
  if (!fullPath.startsWith(`${publicRoot}${path.sep}`)) return json(response, 404, { error: "not found" });
  serveFile(response, fullPath);
}

function clamp(value, fallback, min, max) {
  const number = Number(value);
  return Number.isInteger(number) ? Math.max(min, Math.min(max, number)) : fallback;
}

function spawnTerminal(message) {
  const cwd = resolveWorkspace(message.cwd);
  const cols = clamp(message.cols, 120, 20, 400);
  const rows = clamp(message.rows, 36, 5, 200);
  const profile = resolveTerminalProfile(message.mode);
  const args = profile.mode === "codex" ? [...profile.args, "--cd", cwd] : profile.args;
  return {
    cwd,
    profile,
    cols,
    rows,
    terminal: pty.spawn(profile.bin, args, {
      name: "xterm-256color",
      cols,
      rows,
      cwd,
      env: { ...process.env, TERM: "xterm-256color", COLORTERM: "truecolor" }
    })
  };
}

function eventSize(event) {
  return 96 + (typeof event.data === "string" ? Buffer.byteLength(event.data) : 0);
}

function compactHttpEvents(session) {
  if (session.eventStartIndex < 1024 || session.eventStartIndex * 2 < session.events.length) return;
  session.events = session.events.slice(session.eventStartIndex);
  session.eventStartIndex = 0;
}

function notifyHttpWaiters(session) {
  if (session.waiterNotificationScheduled) return;
  session.waiterNotificationScheduled = true;
  setImmediate(() => {
    session.waiterNotificationScheduled = false;
    for (const flush of [...session.waiters]) flush();
  });
}

function pushHttpEvent(session, event) {
  session.updatedAt = new Date().toISOString();
  const storedEvent = { sequence: ++session.sequence, ...event };
  const storedBytes = eventSize(storedEvent);
  session.events.push(storedEvent);
  session.eventBytes += storedBytes;
  while (
    session.events.length - session.eventStartIndex > maxSessionEvents ||
    session.eventBytes > maxSessionEventBytes
  ) {
    const discarded = session.events[session.eventStartIndex];
    session.eventBytes -= eventSize(discarded);
    session.events[session.eventStartIndex++] = null;
  }
  compactHttpEvents(session);
  notifyHttpWaiters(session);
  return storedEvent.sequence;
}

function resolveTerminalStateWaiters(session) {
  for (const waiter of [...session.stateWaiters]) {
    if (session.stateAppliedSequence < waiter.sequence) continue;
    session.stateWaiters.delete(waiter);
    waiter.resolve();
  }
}

function flushTerminalState(session) {
  session.stateFlushScheduled = false;
  if (session.stateWriting || !session.statePending.length) return;
  const pending = session.statePending.splice(0);
  const data = pending.map((entry) => entry.data).join("");
  const sequence = pending.at(-1).sequence;
  session.stateWriting = true;
  session.stateTerminal.write(data, () => {
    session.stateAppliedSequence = sequence;
    session.stateWriting = false;
    resolveTerminalStateWaiters(session);
    scheduleTerminalStateFlush(session);
  });
}

function scheduleTerminalStateFlush(session) {
  if (session.stateWriting || session.stateFlushScheduled || !session.statePending.length) return;
  session.stateFlushScheduled = true;
  setImmediate(() => flushTerminalState(session));
}

function updateTerminalState(session, data, sequence) {
  session.statePending.push({ data, sequence });
  scheduleTerminalStateFlush(session);
}

function waitForTerminalState(session, sequence) {
  if (session.stateAppliedSequence >= sequence) return Promise.resolve();
  return new Promise((resolve) => {
    session.stateWaiters.add({ sequence, resolve });
    scheduleTerminalStateFlush(session);
  });
}

async function snapshotTerminalState(session) {
  await waitForTerminalState(session, session.stateQueuedSequence);
  return {
    data: session.serializeAddon.serialize(),
    cursor: session.stateAppliedSequence,
    controllerId: session.controllerId
  };
}

function touchHttpSession(session) {
  session.updatedAt = new Date().toISOString();
}

function scheduleHttpSessionDelete(session, delay = closedSessionRetentionMs) {
  clearTimeout(session.deleteTimer);
  session.deleteTimer = setTimeout(() => {
    httpSessions.delete(session.id);
    session.stateTerminal.dispose();
  }, delay);
}

function serializeHttpSession(session) {
  return {
    id: session.id,
    cwd: session.cwd,
    pid: session.pid,
    command: session.command,
    mode: session.mode,
    running: Boolean(session.terminal),
    closing: Boolean(session.closeRequested),
    sequence: session.sequence,
    controllerId: session.controllerId,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt
  };
}

function createHttpSession(message) {
  const { cwd, profile, cols, rows, terminal } = spawnTerminal(message);
  const stateTerminal = new HeadlessTerminal({
    cols,
    rows,
    scrollback: terminalScrollback,
    allowProposedApi: true
  });
  const serializeAddon = new SerializeAddon();
  stateTerminal.loadAddon(serializeAddon);
  const now = new Date().toISOString();
  const session = {
    id: crypto.randomUUID(),
    cwd,
    terminal,
    pid: terminal.pid,
    command: profile.label,
    mode: profile.mode,
    sequence: 0,
    events: [],
    eventStartIndex: 0,
    eventBytes: 0,
    waiters: new Set(),
    waiterNotificationScheduled: false,
    controllerId: typeof message.clientId === "string" ? requireClientId(message.clientId) : null,
    stateTerminal,
    serializeAddon,
    statePending: [],
    stateWriting: false,
    stateFlushScheduled: false,
    stateQueuedSequence: 0,
    stateAppliedSequence: 0,
    stateWaiters: new Set(),
    closeRequested: false,
    deleteTimer: null,
    createdAt: now,
    updatedAt: now
  };
  httpSessions.set(session.id, session);
  sessions.add(terminal);
  terminal.onData((data) => {
    const sequence = pushHttpEvent(session, { type: "output", data });
    session.stateQueuedSequence = sequence;
    updateTerminalState(session, data, sequence);
  });
  terminal.onExit(({ exitCode, signal }) => {
    sessions.delete(terminal);
    if (session.terminal === terminal) session.terminal = null;
    pushHttpEvent(session, { type: "exit", exitCode, signal });
    scheduleHttpSessionDelete(session);
  });
  return session;
}

function listHttpSessions() {
  return [...httpSessions.values()]
    .map(serializeHttpSession)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

function httpEventsAfter(session, after) {
  const firstEvent = session.events[session.eventStartIndex];
  const earliestSequence = firstEvent?.sequence || session.sequence + 1;
  if (after > session.sequence || after < earliestSequence - 1) {
    return { resetRequired: true, events: [], cursor: session.sequence };
  }
  const firstIndex = session.eventStartIndex + Math.max(0, after - earliestSequence + 1);
  const events = session.events.slice(firstIndex);
  return {
    resetRequired: false,
    events,
    cursor: events.at(-1)?.sequence || after
  };
}

function pollHttpSession(request, response, session, after) {
  touchHttpSession(session);
  let timer;
  const flush = () => {
    if (response.writableEnded) return cleanup();
    const result = httpEventsAfter(session, after);
    if (!result.resetRequired && !result.events.length && session.terminal) return;
    cleanup();
    json(response, 200, result);
  };
  const cleanup = () => {
    clearTimeout(timer);
    session.waiters.delete(flush);
    response.off("close", cleanup);
  };
  session.waiters.add(flush);
  response.on("close", cleanup);
  timer = setTimeout(() => {
    cleanup();
    if (!response.writableEnded) json(response, 200, { resetRequired: false, events: [], cursor: after });
  }, pollTimeoutMs);
  flush();
}

function actOnHttpSession(session, message) {
  touchHttpSession(session);
  const clientId = requireClientId(message.clientId);
  if (message.type === "claim") {
    session.controllerId = clientId;
    pushHttpEvent(session, { type: "control", controllerId: clientId });
    return { controllerId: clientId };
  }
  if (session.controllerId !== clientId) {
    throw httpError(409, "This browser is in read-only mode; take control before sending terminal actions");
  }
  if (!session.terminal) throw new Error("Terminal is not running");
  if (message.type === "input" && typeof message.data === "string") {
    if (Buffer.byteLength(message.data) > inputMaxBytes) throw new Error("terminal input is too large");
    return session.terminal.write(message.data);
  }
  if (message.type === "resize") {
    const cols = clamp(message.cols, 120, 20, 400);
    const rows = clamp(message.rows, 36, 5, 200);
    session.stateTerminal.resize(cols, rows);
    return session.terminal.resize(cols, rows);
  }
  if (message.type === "kill") {
    session.closeRequested = true;
    return session.terminal.kill();
  }
  throw new Error("Unsupported terminal action");
}

const server = http.createServer(async (request, response) => {
  const url = new URL(request.url, `http://${request.headers.host || "localhost"}`);
  if (url.pathname.startsWith("/api/") && !authorized(request, url)) {
    response.writeHead(401, { "WWW-Authenticate": "Bearer" });
    return response.end("Unauthorized");
  }
  try {
    if (request.method === "GET" && url.pathname === "/api/health") {
      return json(response, 200, {
        ready: true,
        workspace: defaultWorkspace,
        activeTerminals: sessions.size,
        maxTerminalSessions,
        terminal: publicTerminalProfile(defaultTerminalProfile()),
        terminals: listTerminalProfiles()
      });
    }
    if (request.method === "GET" && url.pathname === "/api/workspaces") {
      return json(response, 200, {
        root: allowedWorkspaceRoot,
        workspaces: await listWorkspaces(),
        terminal: publicTerminalProfile(defaultTerminalProfile()),
        terminals: listTerminalProfiles()
      });
    }
    if (request.method === "POST" && url.pathname === "/api/terminal-sessions") {
      const message = await readJson(request);
      if (sessions.size >= maxTerminalSessions) {
        throw httpError(429, `Active terminal limit reached (${maxTerminalSessions})`);
      }
      const session = createHttpSession(message);
      return json(response, 201, serializeHttpSession(session));
    }
    if (request.method === "GET" && url.pathname === "/api/terminal-sessions") {
      return json(response, 200, { sessions: listHttpSessions() });
    }
    const sessionMatch = url.pathname.match(/^\/api\/terminal-sessions\/([^/]+)$/);
    if (request.method === "GET" && sessionMatch) {
      const session = httpSessions.get(decodeURIComponent(sessionMatch[1]));
      if (!session) return json(response, 404, { error: "terminal session not found" });
      return json(response, 200, serializeHttpSession(session));
    }
    const snapshotMatch = url.pathname.match(/^\/api\/terminal-sessions\/([^/]+)\/snapshot$/);
    if (request.method === "GET" && snapshotMatch) {
      const session = httpSessions.get(decodeURIComponent(snapshotMatch[1]));
      if (!session) return json(response, 404, { error: "terminal session not found" });
      return json(response, 200, await snapshotTerminalState(session));
    }
    const eventsMatch = url.pathname.match(/^\/api\/terminal-sessions\/([^/]+)\/events$/);
    if (request.method === "GET" && eventsMatch) {
      const session = httpSessions.get(decodeURIComponent(eventsMatch[1]));
      if (!session) return json(response, 404, { error: "terminal session not found" });
      return pollHttpSession(request, response, session, clamp(url.searchParams.get("after"), 0, 0, Number.MAX_SAFE_INTEGER));
    }
    const actionsMatch = url.pathname.match(/^\/api\/terminal-sessions\/([^/]+)\/actions$/);
    if (request.method === "POST" && actionsMatch) {
      const session = httpSessions.get(decodeURIComponent(actionsMatch[1]));
      if (!session) return json(response, 404, { error: "terminal session not found" });
      const result = actOnHttpSession(session, await readJson(request));
      return json(response, 200, { ok: true, ...(result || {}) });
    }
    if (url.pathname.startsWith("/api/")) return json(response, 404, { error: "not found" });
    serveStatic(response, url.pathname);
  } catch (error) {
    json(response, error.statusCode || 500, { error: error.message });
  }
});

server.listen(port, host, () => {
  console.log(`Web Terminal Gateway listening on http://${host}:${port}`);
});

function shutdown() {
  for (const terminal of sessions) terminal.kill();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 2000).unref();
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
