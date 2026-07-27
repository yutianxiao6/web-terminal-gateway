"use strict";

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const systemRoot = path.parse(root).root;
const port = 18787;
const authToken = "test-only-token";
const clientA = "smoke-client-a";
const clientB = "smoke-client-b";
let base = `http://127.0.0.1:${port}`;
function startServer(extraEnv = {}, activePort = port) {
  return spawn(process.execPath, ["server.js"], {
    cwd: root,
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: String(activePort),
      WEB_AUTH_TOKEN: authToken,
      DEFAULT_WORKSPACE: root,
      ALLOWED_WORKSPACE_ROOT: systemRoot,
      CODEX_BIN: process.execPath,
      CODEX_ARGS: JSON.stringify([path.join(root, "test", "fake-codex.js")]),
      MAX_SESSION_EVENT_BYTES: "1024",
      MAX_TERMINAL_SESSIONS: "3",
      JSON_MAX_BYTES: "4096",
      ...extraEnv
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
}

let server = startServer();

let serverOutput = "";
server.stdout.on("data", (chunk) => { serverOutput += chunk; });
server.stderr.on("data", (chunk) => { serverOutput += chunk; });
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function request(pathname, options = {}) {
  const response = await fetch(`${base}${pathname}`, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${authToken}`,
      ...(options.headers || {})
    }
  });
  const body = await response.json();
  assert.ok(response.ok, `${pathname} failed: ${JSON.stringify(body)}`);
  return body;
}

function stopServer() {
  if (!server || server.exitCode !== null || server.signalCode !== null || server.killed) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, 1000);
    server.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    server.kill("SIGTERM");
  });
}

async function waitFor(predicate, label) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (server.exitCode !== null || server.signalCode !== null) {
      throw new Error(`Server exited before ${label}: ${serverOutput}`);
    }
    const result = await predicate();
    if (result) return result;
    await wait(20);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function waitForSessionEvent(sessionId, cursor, predicate, label) {
  for (let attempt = 0; attempt < 20; attempt++) {
    const next = await request(`/api/terminal-sessions/${sessionId}/events?after=${cursor}`);
    cursor = next.cursor;
    if (next.events.some(predicate)) return { cursor, events: next.events };
  }
  throw new Error(`Timed out waiting for ${label}`);
}

(async () => {
  try {
    await waitFor(async () => {
      try {
        return (await fetch(`${base}/api/health`, {
          headers: { Authorization: `Bearer ${authToken}` }
        })).ok;
      } catch {
        return false;
      }
    }, "health");
    const unauthorized = await fetch(`${base}/api/health`);
    assert.equal(unauthorized.status, 401);
    const health = await (await fetch(`${base}/api/health`, {
      headers: { Authorization: `Bearer ${authToken}` }
    })).json();
    assert.equal(health.terminal.mode, "codex");
    assert.equal(health.maxTerminalSessions, 3);
    assert.ok(health.terminals.some((profile) => profile.mode === "codex"));
    assert.ok(health.terminals.some((profile) => profile.mode === "shell"));
    const workspaces = await (await fetch(`${base}/api/workspaces`, {
      headers: { Authorization: `Bearer ${authToken}` }
    })).json();
    assert.ok(workspaces.workspaces.includes(root));
    assert.ok(workspaces.workspaces.includes(systemRoot));

    const invalidJson = await fetch(`${base}/api/terminal-sessions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${authToken}` },
      body: "{"
    });
    assert.equal(invalidJson.status, 400);
    const oversizedJson = await fetch(`${base}/api/terminal-sessions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${authToken}` },
      body: JSON.stringify({ padding: "x".repeat(5000) })
    });
    assert.equal(oversizedJson.status, 413);

    const session = await request("/api/terminal-sessions", {
      method: "POST",
      body: JSON.stringify({ cwd: root, cols: 90, rows: 24, clientId: clientA })
    });
    const secondSession = await request("/api/terminal-sessions", {
      method: "POST",
      body: JSON.stringify({ cwd: root, cols: 80, rows: 20, clientId: clientA })
    });
    const list = await request("/api/terminal-sessions");
    assert.equal(list.sessions.filter((item) => item.running).length, 2);
    assert.ok(list.sessions.some((item) => item.id === session.id));
    assert.ok(list.sessions.some((item) => item.id === secondSession.id));

    const first = await request(`/api/terminal-sessions/${session.id}/events?after=0`);
    assert.ok(first.events.some((event) => event.data?.includes("startup-one")));
    assert.ok(!first.events.some((event) => event.data?.includes("-two")));
    const second = await request(`/api/terminal-sessions/${session.id}/events?after=${first.cursor}`);
    assert.ok(second.events.some((event) => event.data?.includes("-two")));
    const snapshot = await request(`/api/terminal-sessions/${session.id}/snapshot`);
    assert.ok(snapshot.data.includes("startup-one-two"));
    assert.ok(snapshot.cursor >= second.cursor);
    assert.equal(snapshot.controllerId, clientA);
    await request(`/api/terminal-sessions/${session.id}/actions`, {
      method: "POST",
      body: JSON.stringify({ type: "resize", cols: 100, rows: 30, clientId: clientA })
    });
    await request(`/api/terminal-sessions/${session.id}/actions`, {
      method: "POST",
      body: JSON.stringify({ type: "input", data: "resume\r", clientId: clientA })
    });
    let resumed = await waitForSessionEvent(
      session.id,
      second.cursor,
      (event) => event.data?.includes('INPUT:"resume\\n"'),
      "input after HTTP reconnect"
    );

    await request(`/api/terminal-sessions/${session.id}/actions`, {
      method: "POST",
      body: JSON.stringify({ type: "claim", clientId: clientB })
    });
    const blockedInput = await fetch(`${base}/api/terminal-sessions/${session.id}/actions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${authToken}`
      },
      body: JSON.stringify({ type: "input", data: "blocked\r", clientId: clientA })
    });
    assert.equal(blockedInput.status, 409);
    await request(`/api/terminal-sessions/${session.id}/actions`, {
      method: "POST",
      body: JSON.stringify({ type: "input", data: "second-browser\r", clientId: clientB })
    });
    resumed = await waitForSessionEvent(
      session.id,
      resumed.cursor,
      (event) => event.data?.includes('INPUT:"second-browser\\n"'),
      "input from the latest browser controller"
    );
    await request(`/api/terminal-sessions/${session.id}/actions`, {
      method: "POST",
      body: JSON.stringify({ type: "claim", clientId: clientA })
    });

    const gapSession = await request("/api/terminal-sessions", {
      method: "POST",
      body: JSON.stringify({ cwd: root, cols: 90, rows: 24, clientId: clientA })
    });
    await request(`/api/terminal-sessions/${gapSession.id}/actions`, {
      method: "POST",
      body: JSON.stringify({ type: "input", data: "__BIG_OUTPUT__\r", clientId: clientA })
    });
    await waitFor(async () => {
      const current = await request(`/api/terminal-sessions/${gapSession.id}/snapshot`);
      return current.data.includes("BIG_OUTPUT_END");
    }, "large-output terminal snapshot");
    const stalePoll = await request(`/api/terminal-sessions/${gapSession.id}/events?after=0`);
    assert.equal(stalePoll.resetRequired, true);
    assert.equal(stalePoll.events.length, 0);
    const overLimit = await fetch(`${base}/api/terminal-sessions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${authToken}` },
      body: JSON.stringify({ cwd: root, cols: 90, rows: 24, clientId: clientA })
    });
    assert.equal(overLimit.status, 429);

    const secondSessionStartup = await request(`/api/terminal-sessions/${secondSession.id}/events?after=0`);
    assert.ok(secondSessionStartup.events.some((event) => event.data?.includes("startup-one")));

    await request(`/api/terminal-sessions/${session.id}/actions`, {
      method: "POST",
      body: JSON.stringify({ type: "kill", clientId: clientA })
    });
    resumed = await waitForSessionEvent(
      session.id,
      resumed.cursor,
      (event) => event.type === "exit",
      "explicit first session close"
    );
    assert.ok(resumed);

    await request(`/api/terminal-sessions/${secondSession.id}/actions`, {
      method: "POST",
      body: JSON.stringify({ type: "input", data: "exit\r", clientId: clientA })
    });
    await waitForSessionEvent(
      secondSession.id,
      secondSessionStartup.cursor,
      (event) => event.type === "exit" && event.exitCode === 7,
      "second session exit"
    );

    const shellSession = await request("/api/terminal-sessions", {
      method: "POST",
      body: JSON.stringify({ mode: "shell", cwd: root, cols: 90, rows: 24, clientId: clientA })
    });
    assert.equal(shellSession.mode, "shell");
    assert.equal(shellSession.cwd, root);
    await request(`/api/terminal-sessions/${shellSession.id}/actions`, {
      method: "POST",
      body: JSON.stringify({ type: "input", data: "echo SHELL_PROXY_OK\n", clientId: clientA })
    });
    const shellResult = await waitForSessionEvent(
      shellSession.id,
      0,
      (event) => event.data?.includes("SHELL_PROXY_OK"),
      "shell command output"
    );
    await request(`/api/terminal-sessions/${shellSession.id}/actions`, {
      method: "POST",
      body: JSON.stringify({ type: "kill", clientId: clientA })
    });
    await waitForSessionEvent(
      shellSession.id,
      shellResult.cursor,
      (event) => event.type === "exit",
      "shell session close"
    );
    const shellTail = await request(`/api/terminal-sessions/${shellSession.id}/events?after=0`);
    assert.ok(shellTail.events.some((event) => event.data?.includes("SHELL_PROXY_OK")));
    assert.ok(shellTail.events.some((event) => event.type === "exit"));

    const rootShellSession = await request("/api/terminal-sessions", {
      method: "POST",
      body: JSON.stringify({ mode: "shell", cwd: systemRoot, cols: 90, rows: 24, clientId: clientA })
    });
    assert.equal(rootShellSession.cwd, systemRoot);
    await request(`/api/terminal-sessions/${rootShellSession.id}/actions`, {
      method: "POST",
      body: JSON.stringify({ type: "input", data: "pwd; echo ROOT_PATH_OK\n", clientId: clientA })
    });
    const rootShellResult = await waitForSessionEvent(
      rootShellSession.id,
      0,
      (event) => event.data?.includes("ROOT_PATH_OK"),
      "root path shell output"
    );
    await request(`/api/terminal-sessions/${rootShellSession.id}/actions`, {
      method: "POST",
      body: JSON.stringify({ type: "kill", clientId: clientA })
    });
    await waitForSessionEvent(
      rootShellSession.id,
      rootShellResult.cursor,
      (event) => event.type === "exit",
      "root path shell close"
    );

    console.log("smoke test passed");
  } finally {
    await stopServer();
  }
})().catch((error) => {
  console.error(error);
  console.error(serverOutput);
  server.kill("SIGTERM");
  process.exitCode = 1;
});

process.on("exit", () => {
  if (!server.killed) server.kill("SIGTERM");
});
