"use strict";

const query = new URLSearchParams(location.search);
const suppliedToken = query.get("token");
if (suppliedToken) {
  localStorage.setItem("terminalGatewayToken", suppliedToken);
  query.delete("token");
  history.replaceState(null, "", `${location.pathname}${query.size ? `?${query}` : ""}${location.hash}`);
}
let token = suppliedToken || localStorage.getItem("terminalGatewayToken") || "";
const basePath = location.pathname.replace(/\/[^/]*$/, "");
const $ = (selector) => document.querySelector(selector);
const activeSessionKey = "terminalGatewayActiveSessionId";
const clientIdKey = "terminalGatewayClientId";
let clientId = sessionStorage.getItem(clientIdKey);
if (!clientId) {
  clientId = crypto.randomUUID();
  sessionStorage.setItem(clientIdKey, clientId);
}
const escapeHtml = (value) => String(value).replace(/[&<>"]/g, (character) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;"
})[character]);
const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

const terminal = new Terminal({
  cursorBlink: true,
  convertEol: false,
  fontFamily: '"SFMono-Regular", Consolas, "Liberation Mono", monospace',
  fontSize: 14,
  scrollback: 10000,
  theme: { background: "#101311", foreground: "#e6ebe7", cursor: "#b7ed70" }
});
const fitAddon = new FitAddon.FitAddon();
terminal.loadAddon(fitAddon);
const terminalElement = $("#terminal");
terminal.open(terminalElement);
fitAddon.fit();
terminal.focus();

let connected = false;
let sessionId = null;
let sessions = [];
let hasControl = false;
let acceptingInput = false;
let pollGeneration = 0;
let activePollController = null;
let inputBuffer = "";
let inputTimer;
let inputSendQueue = Promise.resolve();
let terminalLabel = "终端";
let fitFrame = 0;
let touchScrollY = null;
let touchScrollRemainder = 0;
const mobileControlsQuery = window.matchMedia("(max-width: 760px)");
const terminalLabels = new Map([["codex", "Codex CLI"], ["shell", "Linux 终端"]]);

function scheduleFit() {
  if (fitFrame) return;
  fitFrame = requestAnimationFrame(() => {
    fitFrame = 0;
    fitAddon.fit();
  });
}

function setControlsExpanded(expanded) {
  const isExpanded = mobileControlsQuery.matches && expanded;
  document.body.classList.toggle("controls-expanded", isExpanded);
  const toggle = $("#toolbarToggle");
  if (toggle) {
    toggle.textContent = isExpanded ? "隐藏" : "工具";
    toggle.setAttribute("aria-expanded", String(isExpanded));
  }
  scheduleFit();
}

function syncControlsForViewport() {
  setControlsExpanded(document.body.classList.contains("controls-expanded"));
}

function terminalLineHeight() {
  const row = terminalElement.querySelector(".xterm-rows > div");
  return row?.getBoundingClientRect().height || 16;
}

function setStatus(kind, text) {
  $("#statusDot").className = kind;
  $("#statusLabel").textContent = text;
}

function updateButtons() {
  const selected = selectedSession();
  $("#start").disabled = !connected;
  $("#stop").disabled = !sessionId || !hasControl || !selected?.running || selected?.closing;
  $("#takeControl").disabled = !sessionId || hasControl || !selected?.running;
  $("#mode").disabled = !connected;
  $("#workspace").disabled = !connected;
  $("#workspacePreset").disabled = !connected;
  $("#session").disabled = !connected || sessions.length === 0;
}

function dimensions() {
  return { cols: terminal.cols, rows: terminal.rows };
}

async function api(path, options = {}) {
  const request = (includeToken) => fetch(`${basePath}${path}`, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      ...(includeToken && token ? { Authorization: `Bearer ${token}` } : {}),
      ...(options.headers || {})
    }
  });
  let response = await request(true);
  const authenticationChallenge = response.headers.get("WWW-Authenticate") || "";
  if (token && response.status === 401 && /(^|\s|,)Basic\b/i.test(authenticationChallenge)) {
    response = await request(false);
    if (response.ok) {
      token = "";
      localStorage.removeItem("terminalGatewayToken");
    }
  }
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `请求失败 (${response.status})`);
  return body;
}

async function loadWorkspaces() {
  try {
    const result = await api("/api/workspaces");
    terminalLabel = result.terminal?.label || terminalLabel;
    if (Array.isArray(result.terminals)) {
      $("#mode").innerHTML = result.terminals.map((profile) => {
        terminalLabels.set(profile.mode, profile.label);
        return `<option value="${escapeHtml(profile.mode)}">${escapeHtml(profile.label)}</option>`;
      }).join("");
      $("#mode").value = result.terminal?.mode || $("#mode").value;
    }
    $("#workspacePreset").innerHTML = result.workspaces.map((workspace) =>
      `<option value="${escapeHtml(workspace)}">${escapeHtml(workspace)}</option>`
    ).join("");
    $("#workspaceOptions").innerHTML = result.workspaces.map((workspace) =>
      `<option value="${escapeHtml(workspace)}"></option>`
    ).join("");
    if (!$("#workspace").value) $("#workspace").value = result.root || result.workspaces[0] || "/";
    connected = true;
    setStatus("ready", `${terminalLabel} HTTP 代理已连接`);
    updateButtons();
  } catch (error) {
    connected = false;
    setStatus("error", error.message);
    updateButtons();
  }
}

function selectedSession() {
  return sessions.find((session) => session.id === sessionId) || null;
}

function normalizeSession(session) {
  return {
    ...session,
    mode: session.mode || "codex",
    command: session.command || terminalLabels.get(session.mode || "codex") || "终端",
    running: session.running !== false,
    closing: Boolean(session.closing),
    sequence: session.sequence || 0
  };
}

function sessionName(session, index) {
  const workspace = session.cwd.split(/[\\/]/).filter(Boolean).at(-1) || session.cwd;
  const state = session.running ? (session.closing ? "关闭中" : "运行中") : "已退出";
  return `#${index + 1} ${session.command} · ${workspace} (${state})`;
}

function renderSessions() {
  if (!sessions.length) {
    $("#session").innerHTML = '<option value="">无运行会话</option>';
    $("#session").value = "";
    updateButtons();
    return;
  }
  $("#session").innerHTML = sessions.map((session, index) =>
    `<option value="${escapeHtml(session.id)}">${escapeHtml(sessionName(session, index))}</option>`
  ).join("");
  if (sessionId && sessions.some((session) => session.id === sessionId)) {
    $("#session").value = sessionId;
  } else {
    $("#session").value = "";
  }
  updateButtons();
}

async function loadSessions() {
  let result;
  try {
    result = await api("/api/terminal-sessions");
  } catch (error) {
    if (error.message !== "not found") throw error;
    sessions = sessionId ? [normalizeSession({ id: sessionId, cwd: currentWorkspace() })] : [];
    renderSessions();
    return sessions;
  }
  sessions = (result.sessions || []).map(normalizeSession);
  if (sessionId && !sessions.some((session) => session.id === sessionId)) {
    stopPolling();
    pollGeneration++;
    sessionId = null;
    sessionStorage.removeItem(activeSessionKey);
  }
  renderSessions();
  return sessions;
}

async function sendAction(action, keepalive = false, targetSessionId = sessionId) {
  if (!targetSessionId) return;
  return api(`/api/terminal-sessions/${encodeURIComponent(targetSessionId)}/actions`, {
    method: "POST",
    body: JSON.stringify({ ...action, clientId }),
    keepalive
  });
}

function enqueueInput(data) {
  const targetSessionId = sessionId;
  if (!targetSessionId || !hasControl || !acceptingInput) return Promise.resolve();
  inputSendQueue = inputSendQueue
    .then(() => sendAction({ type: "input", data }, false, targetSessionId))
    .catch((error) => {
      if (targetSessionId === sessionId && error.message.includes("read-only")) {
        hasControl = false;
        acceptingInput = false;
        updateButtons();
      }
      setStatus("error", error.message);
    });
  return inputSendQueue;
}

function handleEvents(id, events) {
  let output = "";
  const flushOutput = () => {
    if (!output) return;
    if (sessionId === id) terminal.write(output);
    output = "";
  };
  for (const event of events) {
    if (event.type === "output") {
      output += event.data;
      continue;
    }
    flushOutput();
    if (event.type === "control" && sessionId === id) {
      hasControl = event.controllerId === clientId;
      acceptingInput = hasControl;
      const session = selectedSession();
      if (session) session.controllerId = event.controllerId;
      updateButtons();
      setStatus(hasControl ? "ready" : "idle", hasControl ? `${terminalLabel} 输入已接管` : `${terminalLabel} 只读；点击终端可接管输入`);
    }
    if (event.type === "exit") {
      if (sessionId === id) {
        sessionId = null;
        hasControl = false;
        acceptingInput = false;
        sessionStorage.removeItem(activeSessionKey);
      }
      pollGeneration++;
      updateButtons();
      setStatus("idle", `${terminalLabel} 已退出 (${event.exitCode})`);
      terminal.write(`\r\n\x1b[90m[${terminalLabel} 已退出，退出码 ${event.exitCode}]\x1b[0m\r\n`);
      loadSessions().catch(() => {});
    }
  }
  flushOutput();
}

function stopPolling() {
  activePollController?.abort();
  activePollController = null;
}

async function restoreSnapshot(id, generation) {
  const snapshot = await api(`/api/terminal-sessions/${encodeURIComponent(id)}/snapshot`);
  if (sessionId !== id || pollGeneration !== generation) return null;
  terminal.reset();
  await writeTerminal(snapshot.data);
  if (sessionId !== id || pollGeneration !== generation) return null;
  hasControl = snapshot.controllerId === clientId;
  acceptingInput = hasControl;
  updateButtons();
  return snapshot;
}

async function pollEvents(id, generation, startCursor = 0) {
  let cursor = startCursor;
  while (sessionId === id && pollGeneration === generation) {
    const controller = new AbortController();
    activePollController = controller;
    try {
      const result = await api(`/api/terminal-sessions/${encodeURIComponent(id)}/events?after=${cursor}`, {
        signal: controller.signal
      });
      if (sessionId !== id || pollGeneration !== generation) return;
      if (result.resetRequired) {
        const snapshot = await restoreSnapshot(id, generation);
        if (!snapshot) return;
        cursor = snapshot.cursor;
        continue;
      }
      cursor = result.cursor;
      handleEvents(id, result.events);
      if (sessionId === id) {
        setStatus(hasControl ? "ready" : "idle", hasControl ? `${terminalLabel} 运行中 (HTTP)` : `${terminalLabel} 只读；点击终端可接管输入`);
      }
    } catch (error) {
      if (sessionId !== id || pollGeneration !== generation) return;
      if (error.name === "AbortError") return;
      setStatus("error", "网络中断，正在通过 HTTP 重连");
      await wait(1200);
    } finally {
      if (activePollController === controller) activePollController = null;
    }
  }
}

function writeTerminal(data) {
  return new Promise((resolve) => terminal.write(data || "", resolve));
}

async function claimControl(id = sessionId, enableInput = true) {
  if (!id) return false;
  const result = await sendAction({ type: "claim" }, false, id);
  if (sessionId !== id) return false;
  hasControl = result.controllerId === clientId;
  acceptingInput = enableInput && hasControl;
  const session = selectedSession();
  if (session) session.controllerId = result.controllerId;
  updateButtons();
  if (acceptingInput) {
    const { cols, rows } = dimensions();
    sendAction({ type: "resize", cols, rows }, false, id).catch(() => {});
  }
  return hasControl;
}

async function attachSession(id, takeControl = true) {
  const session = sessions.find((candidate) => candidate.id === id);
  if (!session) {
    stopPolling();
    sessionId = null;
    hasControl = false;
    acceptingInput = false;
    sessionStorage.removeItem(activeSessionKey);
    pollGeneration++;
    renderSessions();
    setStatus("idle", "未选择会话");
    return;
  }
  flushInputBuffer();
  acceptingInput = false;
  hasControl = false;
  sessionId = id;
  sessionStorage.setItem(activeSessionKey, id);
  $("#session").value = id;
  terminalLabel = session.command || terminalLabels.get(session.mode) || terminalLabel;
  if ([...$("#mode").options].some((option) => option.value === session.mode)) {
    $("#mode").value = session.mode;
  }
  $("#workspace").value = session.cwd;
  if ([...$("#workspacePreset").options].some((option) => option.value === session.cwd)) $("#workspacePreset").value = session.cwd;
  stopPolling();
  const generation = ++pollGeneration;
  terminal.reset();
  updateButtons();
  setStatus("ready", `正在恢复 ${terminalLabel} 会话`);
  setControlsExpanded(false);
  try {
    if (takeControl) await claimControl(id, false);
    const snapshot = await restoreSnapshot(id, generation);
    if (!snapshot) return;
    terminal.focus();
    if (hasControl) {
      const { cols, rows } = dimensions();
      sendAction({ type: "resize", cols, rows }, false, id).catch(() => {});
    }
    pollEvents(id, generation, snapshot.cursor);
  } catch (error) {
    if (sessionId === id && pollGeneration === generation) {
      hasControl = false;
      acceptingInput = false;
      updateButtons();
      setStatus("error", error.message);
    }
  }
}

async function startTerminal() {
  try {
    flushInputBuffer();
    terminal.reset();
    const session = normalizeSession(await api("/api/terminal-sessions", {
      method: "POST",
      body: JSON.stringify({ mode: $("#mode").value, cwd: currentWorkspace(), clientId, ...dimensions() })
    }));
    await loadSessions();
    if (!sessions.some((candidate) => candidate.id === session.id)) {
      sessions.push(session);
      renderSessions();
    }
    attachSession(session.id);
    setControlsExpanded(false);
    setStatus("ready", `${terminalLabel} 启动中 (HTTP)`);
  } catch (error) {
    setStatus("error", error.message);
  }
}

function currentWorkspace() {
  return $("#workspace").value.trim() || "/";
}

function queueInput(data) {
  if (!sessionId || !hasControl || !acceptingInput) {
    setStatus("idle", `${terminalLabel} 只读；请先接管输入`);
    return;
  }
  for (let index = 0; index < data.length; index++) {
    const character = data[index];
    if (character === "\x1b") {
      flushInputBuffer();
      enqueueInput(data.slice(index));
      return;
    }
    if (character < " " || character === "\x7f") {
      flushInputBuffer();
      enqueueInput(character);
    } else {
      inputBuffer += character;
    }
  }
  clearTimeout(inputTimer);
  if (inputBuffer) inputTimer = setTimeout(flushInputBuffer, 20);
}

function flushInputBuffer() {
  clearTimeout(inputTimer);
  if (!inputBuffer) return;
  const buffered = inputBuffer;
  inputBuffer = "";
  enqueueInput(buffered);
}

async function copySelection() {
  const selected = terminal.getSelection();
  if (!selected) return;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(selected);
    } else {
      const textarea = document.createElement("textarea");
      textarea.value = selected;
      textarea.style.position = "fixed";
      textarea.style.opacity = "0";
      document.body.append(textarea);
      textarea.select();
      document.execCommand("copy");
      textarea.remove();
    }
    setStatus("ready", "已复制选中文本");
  } catch (error) {
    setStatus("error", `复制失败: ${error.message}`);
  }
}

async function pasteClipboard() {
  if (!sessionId || !hasControl) return;
  try {
    if (!navigator.clipboard?.readText) throw new Error("当前浏览器不允许直接读取剪贴板");
    const text = await navigator.clipboard.readText();
    if (text) queueInput(text);
  } catch (error) {
    setStatus("error", `粘贴失败: ${error.message}`);
  }
}

async function reconnect() {
  try {
    await loadWorkspaces();
    await loadSessions();
    const saved = sessionStorage.getItem(activeSessionKey);
    const preferred = [sessionId, saved].find((id) => id && sessions.some((session) => session.id === id && session.running));
    const fallback = sessions.find((session) => session.running)?.id;
    const target = preferred || fallback;
    if (target) {
      attachSession(target, false);
    } else {
      setStatus("idle", `没有可恢复的 ${terminalLabel} 会话`);
      updateButtons();
    }
  } catch (error) {
    setStatus("error", error.message);
  }
}

$("#start").onclick = startTerminal;
$("#stop").onclick = () => {
  const targetSessionId = sessionId;
  sendAction({ type: "kill" }, false, targetSessionId)
    .then(() => {
      const session = sessions.find((candidate) => candidate.id === targetSessionId);
      if (session) session.closing = true;
      renderSessions();
      setStatus("idle", `正在关闭 ${terminalLabel} 会话`);
    })
    .catch((error) => setStatus("error", error.message));
};
$("#reconnect").onclick = reconnect;
$("#takeControl").onclick = () => {
  claimControl().then((claimed) => {
    if (!claimed) return;
    terminal.focus();
    setStatus("ready", `${terminalLabel} 输入已接管`);
  }).catch((error) => setStatus("error", error.message));
};
$("#toolbarToggle").onclick = () => setControlsExpanded(!document.body.classList.contains("controls-expanded"));
$("#workspacePreset").onchange = (event) => {
  $("#workspace").value = event.target.value;
};
$("#session").onchange = (event) => {
  const id = event.target.value;
  if (id) attachSession(id);
};
terminalElement.addEventListener("pointerdown", () => {
  if (sessionId && !hasControl) {
    claimControl().then(() => terminal.focus()).catch((error) => setStatus("error", error.message));
  } else {
    terminal.focus();
  }
});
terminalElement.addEventListener("touchstart", (event) => {
  touchScrollY = event.touches.length === 1 ? event.touches[0].clientY : null;
  touchScrollRemainder = 0;
}, { passive: true });
terminalElement.addEventListener("touchmove", (event) => {
  if (event.touches.length !== 1 || touchScrollY === null) return;
  const y = event.touches[0].clientY;
  const delta = touchScrollRemainder + y - touchScrollY;
  const lineHeight = terminalLineHeight();
  const lines = Math.trunc(delta / lineHeight);
  touchScrollY = y;
  if (lines) {
    terminal.scrollLines(-lines);
    touchScrollRemainder = delta - (lines * lineHeight);
  } else {
    touchScrollRemainder = delta;
  }
  if (terminal.buffer.active.length > terminal.rows) event.preventDefault();
}, { passive: false });
terminalElement.addEventListener("touchend", () => {
  touchScrollY = null;
  touchScrollRemainder = 0;
}, { passive: true });
terminalElement.addEventListener("touchcancel", () => {
  touchScrollY = null;
  touchScrollRemainder = 0;
}, { passive: true });
terminal.onData((data) => {
  if (sessionId && hasControl && acceptingInput) queueInput(data);
});
terminal.onResize(({ cols, rows }) => {
  if (sessionId && hasControl && acceptingInput) sendAction({ type: "resize", cols, rows }).catch(() => {});
});
terminal.attachCustomKeyEventHandler((event) => {
  const key = String(event.key || "").toLowerCase();
  const commandKey = event.ctrlKey || event.metaKey;
  if (commandKey && key === "c" && terminal.hasSelection()) {
    copySelection();
    return false;
  }
  if (commandKey && key === "v") {
    pasteClipboard();
    return false;
  }
  return true;
});
window.addEventListener("paste", (event) => {
  if (!sessionId || !hasControl) return;
  const text = event.clipboardData?.getData("text");
  if (!text) return;
  event.preventDefault();
  queueInput(text);
});

function sendMobileInput() {
  const input = $("#mobileInput");
  const value = input.value;
  if (!value || !sessionId) return;
  const send = () => {
    queueInput(`${value}\r`);
    input.value = "";
    input.focus();
  };
  if (hasControl) {
    send();
  } else {
    claimControl().then((claimed) => {
      if (claimed) send();
    }).catch((error) => setStatus("error", error.message));
  }
}

$("#mobileSend").onclick = sendMobileInput;
$("#mobileInput").addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    sendMobileInput();
  }
});
window.addEventListener("resize", scheduleFit);
window.addEventListener("orientationchange", () => setTimeout(scheduleFit, 250));
window.visualViewport?.addEventListener("resize", scheduleFit);
window.visualViewport?.addEventListener("scroll", scheduleFit);
if (mobileControlsQuery.addEventListener) {
  mobileControlsQuery.addEventListener("change", syncControlsForViewport);
} else {
  mobileControlsQuery.addListener(syncControlsForViewport);
}
if ("ResizeObserver" in window) new ResizeObserver(scheduleFit).observe(terminalElement);

syncControlsForViewport();
reconnect();
updateButtons();
