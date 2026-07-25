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
  return page.evaluate(() => document.querySelector(".xterm-rows")?.textContent || "");
}

async function waitForTerminalText(page, text) {
  await page.waitForFunction((expected) => {
    return (document.querySelector(".xterm-rows")?.textContent || "").includes(expected);
  }, { timeout: 5000 }, text);
}

async function attach(page, id) {
  await page.evaluate((target) => attachSession(target), id);
  await page.waitForFunction((target) => sessionId === target && acceptingInput && hasControl, { timeout: 5000 }, id);
}

(async () => {
  let browser;
  let secondContext;
  try {
    await waitForServer();
    browser = await puppeteer.launch({
      executablePath: chromeExecutable,
      headless: true,
      args: ["--no-sandbox", "--disable-dev-shm-usage"]
    });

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

    secondContext = await browser.createBrowserContext();
    const secondPage = await secondContext.newPage();
    await secondPage.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
    await secondPage.goto(`${baseUrl}/?token=${authToken}`, { waitUntil: "domcontentloaded" });
    await secondPage.waitForFunction(() => connected && Boolean(sessionId) && acceptingInput && hasControl, { timeout: 5000 });
    assert.equal(await secondPage.evaluate(() => sessionId), firstId);
    await page.waitForFunction(() => !hasControl && !acceptingInput, { timeout: 5000 });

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

    console.log("browser test passed");
  } finally {
    if (secondContext) await secondContext.close().catch(() => {});
    if (browser) await browser.close().catch(() => {});
    await stopServer();
    clearInterval(keepAlive);
  }
})().catch((error) => {
  console.error(error);
  console.error(serverOutput);
  process.exitCode = 1;
});
