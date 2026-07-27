"use strict";

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const path = require("node:path");
const puppeteer = require("puppeteer-core");

const root = path.resolve(__dirname, "..");
const port = 18788;
const authToken = "browser-test-token";
const baseUrl = `http://127.0.0.1:${port}`;
const chromeExecutable = process.env.CHROME_BIN || "/usr/bin/google-chrome";

const server = spawn(process.execPath, ["server.js"], {
  cwd: root,
  env: {
    ...process.env,
    HOST: "127.0.0.1",
    PORT: String(port),
    WEB_AUTH_TOKEN: authToken,
    DEFAULT_WORKSPACE: root,
    ALLOWED_WORKSPACE_ROOT: path.parse(root).root,
    TERMINAL_MODE: "codex",
    MAX_SESSION_EVENT_BYTES: "1024",
    CODEX_BIN: process.execPath,
    CODEX_ARGS: JSON.stringify([path.join(root, "test", "fake-codex.js")])
  },
  stdio: ["ignore", "pipe", "pipe"]
});
const keepAlive = setInterval(() => {}, 1000);

let serverOutput = "";
server.stdout.on("data", (chunk) => { serverOutput += chunk; });
server.stderr.on("data", (chunk) => { serverOutput += chunk; });

const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

async function waitForServer() {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (server.exitCode !== null || server.signalCode !== null) {
      throw new Error(`Server exited during startup: ${serverOutput}`);
    }
    try {
      const response = await fetch(`${baseUrl}/api/health`, {
        headers: { Authorization: `Bearer ${authToken}` }
      });
      if (response.ok) return;
    } catch {}
    await wait(20);
  }
  throw new Error(`Timed out waiting for browser test server: ${serverOutput}`);
}

async function stopServer() {
  if (server.exitCode !== null || server.signalCode !== null || server.killed) return;
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 1000);
    server.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    server.kill("SIGTERM");
  });
}

async function terminalText(page) {
  return page.evaluate(() => {
    const buffer = terminal.buffer.active;
    const lines = [];
    for (let index = 0; index < buffer.length; index++) {
      lines.push(buffer.getLine(index)?.translateToString(true) || "");
    }
    return lines.join("\n");
  });
}

async function waitForTerminalText(page, text) {
  try {
    await page.waitForFunction((expected) => {
      const buffer = terminal.buffer.active;
      const lines = [];
      for (let index = 0; index < buffer.length; index++) {
        lines.push(buffer.getLine(index)?.translateToString(true) || "");
      }
      return lines.join("\n").includes(expected);
    }, { timeout: 5000, polling: 50 }, text);
  } catch (error) {
    error.message += `\nExpected terminal text: ${text}\nActual terminal text:\n${await terminalText(page)}`;
    throw error;
  }
}

async function attach(page, id) {
  await page.evaluate((target) => attachSession(target), id);
  await page.waitForFunction((target) => sessionId === target && acceptingInput && hasControl, { timeout: 5000, polling: 50 }, id);
}

(async () => {
  let browser;
  try {
    await waitForServer();
    browser = await puppeteer.launch({
      executablePath: chromeExecutable,
      headless: true,
      args: ["--no-sandbox", "--disable-dev-shm-usage"]
    });

    const proxyAuthPage = await browser.newPage();
    let rejectedStaleToken = 0;
    let retriedWithProxyAuth = 0;
    await proxyAuthPage.evaluateOnNewDocument(() => {
      localStorage.setItem("terminalGatewayToken", "stale-proxy-token");
    });
    await proxyAuthPage.setRequestInterception(true);
    proxyAuthPage.on("request", (request) => {
      if (!request.url().startsWith(`${baseUrl}/api/`)) return request.continue();
      const headers = request.headers();
      if (headers.authorization === "Bearer stale-proxy-token") {
        rejectedStaleToken += 1;
        return request.respond({
          status: 401,
          headers: { "Content-Type": "application/json", "WWW-Authenticate": 'Basic realm="test"' },
          body: JSON.stringify({ error: "basic authentication required" })
        });
      }
      if (!headers.authorization) retriedWithProxyAuth += 1;
      return request.continue({ headers: { ...headers, Authorization: `Bearer ${authToken}` } });
    });
    await proxyAuthPage.goto(`${baseUrl}/`, { waitUntil: "domcontentloaded" });
    await proxyAuthPage.waitForFunction(() => connected, { timeout: 5000 });
    assert.equal(rejectedStaleToken, 1, "a stale bearer token should be attempted once");
    assert.ok(retriedWithProxyAuth >= 1, "a Basic-auth proxy challenge should retry without the stale bearer token");
    assert.equal(await proxyAuthPage.evaluate(() => localStorage.getItem("terminalGatewayToken")), null);
    await proxyAuthPage.close();

    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 800 });
    await page.goto(`${baseUrl}/?token=${authToken}`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => connected, { timeout: 5000 });

    await page.click("#start");
    await page.waitForFunction(() => sessions.length === 1 && Boolean(sessionId), { timeout: 5000 });
    const firstId = await page.evaluate(() => sessions[0].id);
    await page.click("#start");
    await page.waitForFunction(() => sessions.length === 2, { timeout: 5000 });
    const [firstSessionId, secondId] = await page.evaluate(() => sessions.map((session) => session.id));
    assert.equal(firstSessionId, firstId);

    await attach(page, firstId);
    await page.evaluate(() => queueInput("FIRST_SESSION_MARK\r"));
    await waitForTerminalText(page, 'INPUT:"FIRST_SESSION_MARK');
    const firstBaseline = (await terminalText(page)).split("FIRST_SESSION_MARK").length - 1;

    await attach(page, secondId);
    await page.evaluate(() => queueInput("SECOND_SESSION_MARK\r"));
    await waitForTerminalText(page, 'INPUT:"SECOND_SESSION_MARK');
    await attach(page, firstId);
    await waitForTerminalText(page, "FIRST_SESSION_MARK");
    const firstAfterSwitch = (await terminalText(page)).split("FIRST_SESSION_MARK").length - 1;
    assert.equal(firstAfterSwitch, firstBaseline, "switching sessions must not duplicate terminal output");

    const secondPage = await browser.newPage();
    await secondPage.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
    await secondPage.goto(`${baseUrl}/?token=${authToken}`, { waitUntil: "domcontentloaded" });
    await secondPage.waitForFunction(() => connected && Boolean(sessionId), { timeout: 5000 });
    assert.equal(await secondPage.evaluate(() => sessionId), firstId);
    assert.equal(await page.evaluate(() => hasControl), true, "opening a new tab must not steal the existing tab's control");
    assert.equal(await secondPage.evaluate(() => hasControl), false);

    await attach(page, firstId);
    await attach(secondPage, secondId);
    assert.equal(await page.evaluate(() => sessionStorage.getItem(activeSessionKey)), firstId);
    assert.equal(await secondPage.evaluate(() => sessionStorage.getItem(activeSessionKey)), secondId);
    assert.notEqual(await page.evaluate(() => clientId), await secondPage.evaluate(() => clientId));
    await Promise.all([
      page.evaluate(() => queueInput("FIRST_TAB_PARALLEL\r")),
      secondPage.evaluate(() => queueInput("SECOND_TAB_PARALLEL\r"))
    ]);
    await Promise.all([
      waitForTerminalText(page, 'INPUT:"FIRST_TAB_PARALLEL'),
      waitForTerminalText(secondPage, 'INPUT:"SECOND_TAB_PARALLEL')
    ]);
    assert.equal(await page.evaluate(() => sessionId), firstId);
    assert.equal(await secondPage.evaluate(() => sessionId), secondId);
    assert.equal(await page.evaluate(() => hasControl), true);
    assert.equal(await secondPage.evaluate(() => hasControl), true);

    await Promise.all([
      page.reload({ waitUntil: "domcontentloaded" }),
      secondPage.reload({ waitUntil: "domcontentloaded" })
    ]);
    await Promise.all([
      page.waitForFunction((target) => connected && sessionId === target && acceptingInput && hasControl, { timeout: 5000, polling: 50 }, firstId),
      secondPage.waitForFunction((target) => connected && sessionId === target && acceptingInput && hasControl, { timeout: 5000, polling: 50 }, secondId)
    ]);

    await attach(secondPage, firstId);
    await page.waitForFunction(() => !hasControl && !acceptingInput, { timeout: 5000, polling: 50 });

    await secondPage.evaluate(() => queueInput("SECOND_BROWSER_MARK\r"));
    await waitForTerminalText(secondPage, "SECOND_BROWSER_MARK");

    await secondPage.evaluate(() => {
      const input = document.querySelector("#mobileInput");
      input.dispatchEvent(new CompositionEvent("compositionstart", { data: "" }));
      input.value = "第三方输入法";
      input.dispatchEvent(new CompositionEvent("compositionupdate", { data: input.value }));
      input.dispatchEvent(new CompositionEvent("compositionend", { data: input.value }));
      input.dispatchEvent(new InputEvent("input", { data: input.value, inputType: "insertCompositionText" }));
    });
    await secondPage.click("#mobileSend");
    await waitForTerminalText(secondPage, "第三方输入法");

    await secondPage.evaluate(() => queueInput("__BIG_OUTPUT__\r"));
    await waitForTerminalText(secondPage, "BIG_OUTPUT_END");

    console.log("browser test passed");
  } finally {
    if (browser) await browser.close().catch(() => {});
    await stopServer();
    clearInterval(keepAlive);
  }
})().catch((error) => {
  console.error(error);
  console.error(serverOutput);
  process.exitCode = 1;
});
