/* eslint-env node */
/* global document, Event */
import assert from "node:assert/strict";
import path from "node:path";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import { _electron as playwrightElectron, chromium } from "playwright-core";

const require = createRequire(import.meta.url);
const electronBinary = require("electron");

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(scriptDir, "..");
const appEntry = path.join(desktopDir, "electron", "main.cjs");
const workspaceRoot = process.env.LUMEN_TEST_WORKSPACE_ROOT || "G:\\Testing Things";
const projectFolderName = process.env.LUMEN_TEST_PROJECT_NAME || "Lumen Test project";
const agentStepTimeoutMs = Number(process.env.LUMEN_AGENT_STEP_TIMEOUT_MS || 900000);
const generatedFileTimeoutMs = Number(process.env.LUMEN_GENERATED_FILE_TIMEOUT_MS || 900000);
const auditFilePath = path.join(process.env.APPDATA || "", "Electron", "lumen-audit.jsonl");

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeoutMs, label) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (await predicate()) return;
    await sleep(250);
  }
  throw new Error(`Timed out waiting for ${label} (${timeoutMs}ms)`);
}

function readAuditEntries() {
  if (!existsSync(auditFilePath)) return [];
  return readFileSync(auditFilePath, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

async function clickButtonByText(page, text) {
  await page.evaluate((targetText) => {
    const buttons = Array.from(document.querySelectorAll("button"));
    const match = buttons.find((button) => button.textContent?.trim() === targetText && !button.disabled);
    if (!match) {
      throw new Error(`Button not found or disabled: ${targetText}`);
    }
    match.click();
  }, text);
}

async function setReasoningLow(page) {
  await page.evaluate(() => {
    const selects = Array.from(document.querySelectorAll("select"));
    const reasoning = selects.find((select) => Array.from(select.options).some((option) => option.value === "low"));
    if (!reasoning) return;
    reasoning.value = "low";
    reasoning.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

async function waitForRendererWorkspace(page, root, timeoutMs = 45000) {
  await page.waitForFunction(
    (expectedRoot) => document.body?.dataset?.workspaceRoot === expectedRoot && document.body?.dataset?.workspaceReady === "true",
    root,
    { timeout: timeoutMs }
  );
  await sleep(350);
}

async function enableAgentFallbacks(page) {
  await page.getByLabel("Allow heuristic fallback").check().catch(() => {});
  await page.getByLabel("Auto-approve actions").check().catch(() => {});
}

async function runPromptAndApply(page, promptText, timeoutMs = agentStepTimeoutMs) {
  let lastError = null;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      await clickButtonByText(page, "Agent");
      await setReasoningLow(page);
      await enableAgentFallbacks(page);
      await page.locator("#agent-prompt").fill(promptText);
      await page.locator("#agent-prompt").press("Control+Enter");
      await waitFor(
        async () =>
          await page
            .evaluate(
              () =>
                Array.from(document.querySelectorAll("button")).some(
                  (button) => button.textContent?.trim() === "Apply Selected" && !button.disabled
                )
            )
            .catch(() => false),
        timeoutMs,
        "agent proposal ready"
      );
      await clickButtonByText(page, "Apply Selected");
      return;
    } catch (error) {
      lastError = error;
      await sleep(1500);
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError || "Prompt apply failed"));
}

async function runStreamProbe(page, config) {
  return await page.evaluate(async (cfg) => {
    const requestId = `real-probe-${Date.now()}`;
    return await new Promise((resolve, reject) => {
      let output = "";
      const offChunk = window.lumen.llm.onChunk((payload) => {
        if (payload.requestId === requestId) output += payload.delta;
      });
      const offDone = window.lumen.llm.onDone((payload) => {
        if (payload.requestId !== requestId) return;
        offChunk();
        offDone();
        offError();
        resolve(output);
      });
      const offError = window.lumen.llm.onError((payload) => {
        if (payload.requestId !== requestId) return;
        offChunk();
        offDone();
        offError();
        reject(new Error(payload.error));
      });
      window.lumen.llm
        .startStream({
          requestId,
          config: cfg,
          messages: [{ role: "user", content: "Reply with a short confirmation that streaming works." }]
        })
        .catch((error) => {
          offChunk();
          offDone();
          offError();
          reject(error instanceof Error ? error : new Error(String(error)));
        });
    });
  }, config);
}

async function main() {
  await mkdir(workspaceRoot, { recursive: true });
  await mkdir(path.join(workspaceRoot, projectFolderName), { recursive: true });
  const artifactsRoot = path.join(desktopDir, ".cache", "real-model-run");
  await mkdir(artifactsRoot, { recursive: true });

  const outputRoot = path.join(workspaceRoot, projectFolderName);
  const outputFolder = projectFolderName;

  const app = await playwrightElectron.launch({
    executablePath: electronBinary,
    args: [appEntry],
    env: {
      ...process.env,
      ELECTRON_ENABLE_LOGGING: "0"
    }
  });

  let approveTimer = null;
  try {
    const page = await app.firstWindow();
    page.on("dialog", (dialog) => {
      dialog.accept().catch(() => {});
    });
    await page.waitForLoadState("domcontentloaded");
    await page.waitForFunction(() => Boolean(window.lumen?.workspace), null, { timeout: 45000 });
    await page.evaluate(() => {
      window.confirm = () => true;
    });

    await page.evaluate(async ({ root }) => {
      await window.lumen.workspace.setRoot({ root, source: "real_model_test" });
      const current = await window.lumen.settings.load();
      await window.lumen.settings.save({
        ...current,
        provider: "ollama",
        baseUrl: "http://localhost:11434/v1",
        model: "qwen2.5-coder:7b",
        helperProvider: "ollama",
        helperBaseUrl: "http://localhost:11434/v1",
        helperModel: "tinyllama:1.1b",
        helperUsesMainConnection: true,
        helperEnabled: true,
        permissionPreset: "trusted_workspace_profile",
        agentProfile: "nemoclaw",
        helperTaskPreset: "terminal_first",
        lowResourceMode: false
      });
    }, { root: outputRoot });
    await waitForRendererWorkspace(page, outputRoot);

    const modelCandidates = [
      { provider: "ollama", baseUrl: "http://localhost:11434/v1", model: "qwen2.5-coder:7b", apiKey: "" },
      { provider: "ollama", baseUrl: "http://localhost:11434/v1", model: "tinyllama:1.1b", apiKey: "" }
    ];
    let llmConfig = modelCandidates[0];
    let connectivity = null;
    let connectionError = "";
    for (const candidate of modelCandidates) {
      const result = await page.evaluate(async (cfg) => await window.lumen.llm.test(cfg), candidate).catch((error) => ({
        ok: false,
        error: error instanceof Error ? error.message : String(error)
      }));
      if (result?.ok) {
        connectivity = result;
        llmConfig = candidate;
        break;
      }
      connectionError = String(result?.error || "unknown error");
    }
    if (!connectivity?.ok) {
      console.warn(`LLM model fallback active: ${connectionError}`);
    }

    let streamProbe = "";
    try {
      streamProbe = await runStreamProbe(page, llmConfig);
    } catch (error) {
      console.warn(`Stream probe skipped: ${error instanceof Error ? error.message : String(error)}`);
    }

    approveTimer = setInterval(() => {
      void clickButtonByText(page, "Approve Action").catch(() => {});
      void clickButtonByText(page, "Approve").catch(() => {});
    }, 300);

    const fullstackSpec = {
      prompts: [
        [
          `Update file "package.json".`,
          "If missing, create it.",
          "Create a minimal hostable Node.js project with no external dependencies.",
          "Add scripts named dev and start that both run server.cjs.",
          "Set the project up for a full-stack website with a login page and JSON backend."
        ].join(" "),
        [
          `Update file "server.cjs".`,
          "If missing, create it.",
          "Build a built-in Node HTTP server that serves the frontend files and exposes /api/login, /api/me, /api/logout, and /api/health.",
          "Use in-memory sessions, a cookie, and a hardcoded demo login of demo / demo123.",
          "Listen on port 3000 and print the local URL so the IDE can detect it.",
          "Keep the implementation dependency-free and production-friendly."
        ].join(" "),
        [
          `Update file "index.html".`,
          "If missing, create it.",
          "Build a polished full-stack website with a visible login page and a post-login dashboard state.",
          "Include hero copy, login form, feature cards, backend status area, and an authenticated dashboard section.",
          "Make it feel like a real product people could host immediately."
        ].join(" "),
        [
          `Update file "styles.css".`,
          "If missing, create it.",
          "Write refined responsive dark-theme styling for the login page, dashboard, cards, forms, and badges.",
          "Keep the UI dense, polished, and visually intentional."
        ].join(" "),
        [
          `Update file "app.js".`,
          "If missing, create it.",
          "Implement login/logout behavior, session checking via /api/me, error handling, and dashboard rendering.",
          "Use plain JavaScript, keep it offline-friendly, and update the UI after login state changes."
        ].join(" "),
        [
          `Update file "README.md".`,
          "If missing, create it.",
          "Document how to run and host the project, including the login credentials and port.",
          "Keep the README short and practical."
        ].join(" ")
      ],
      expectedPaths: ["package.json", "server.cjs", "index.html", "styles.css", "app.js", "README.md"],
      thresholds: { index: 900, css: 700, js: 650, readme: 250, package: 150, server: 900 }
    };

    for (const prompt of fullstackSpec.prompts) {
      await runPromptAndApply(page, prompt);
    }

    const expectedPaths = fullstackSpec.expectedPaths.map((relativePath) => path.join(outputRoot, relativePath));
    for (const filePath of expectedPaths) {
      await waitFor(async () => existsSync(filePath), generatedFileTimeoutMs, `generated file ${filePath}`);
    }

    const indexContent = await readFile(path.join(outputRoot, "index.html"), "utf8");
    const cssContent = await readFile(path.join(outputRoot, "styles.css"), "utf8");
    const jsContent = await readFile(path.join(outputRoot, "app.js"), "utf8");
    const packageContent = await readFile(path.join(outputRoot, "package.json"), "utf8");
    const serverContent = await readFile(path.join(outputRoot, "server.cjs"), "utf8");
    const readmeContent = await readFile(path.join(outputRoot, "README.md"), "utf8");

    assert(indexContent.length > fullstackSpec.thresholds.index, "Generated index.html too small; likely no real generation.");
    assert(cssContent.length > fullstackSpec.thresholds.css, "Generated styles.css too small; likely no real generation.");
    assert(jsContent.length > fullstackSpec.thresholds.js, "Generated app.js too small; likely no real generation.");
    assert(packageContent.length > fullstackSpec.thresholds.package, "Generated package.json too small; likely no real generation.");
    assert(serverContent.length > fullstackSpec.thresholds.server, "Generated server.cjs too small; likely no real generation.");
    assert(readmeContent.length > fullstackSpec.thresholds.readme, "Generated README.md too small; likely no real generation.");

    const previewTerminal = await page.evaluate(async () => {
      return await window.lumen.terminal.create({ cols: 120, rows: 30 });
    });

    const preview = await page.evaluate(
      async ({ targetPath, terminalId }) =>
        await window.lumen.preview.startProject({
          path: targetPath,
          terminalId,
          source: "agent",
          preset: "full_local_workspace",
          approved: true
        }),
      { targetPath: outputRoot, terminalId: previewTerminal.id }
    );
    assert(preview.running, "Static preview did not start.");

    const browserState = await page.evaluate(
      async ({ url }) =>
        await window.lumen.preview.browserConnect({
          url,
          source: "agent",
          preset: "full_local_workspace",
          approved: true
        }),
      { url: preview.url }
    );
    assert(browserState.connected, "Preview browser connection failed.");

    const diagnostics = await page.evaluate(async () => {
      return await window.lumen.preview.browserDiagnostics({
        includeDom: true,
        limit: 30,
        source: "agent",
        preset: "full_local_workspace",
        approved: true
      });
    });
    const screenshot = await page.evaluate(async ({ name }) => {
      return await window.lumen.preview.browserScreenshot({
        fileName: name,
        source: "agent",
        preset: "full_local_workspace",
        approved: true
      });
    }, { name: `${outputFolder}.png` });

    const browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
    const websitePage = await context.newPage();
    await websitePage.goto(preview.url, { waitUntil: "domcontentloaded" });
    await waitFor(
      async () => (await websitePage.locator('input[name="username"]').count()) > 0,
      30000,
      "login page"
    );

    await websitePage.locator('input[name="username"]').fill("demo");
    await websitePage.locator('input[name="password"]').fill("demo123");
    await websitePage.getByRole("button", { name: /sign in/i }).click();
    await waitFor(
      async () => (await websitePage.locator("text=Welcome back").count()) > 0,
      30000,
      "dashboard after login"
    );

    await websitePage.getByRole("button", { name: /log out/i }).click().catch(() => {});
    await websitePage.locator('input[name="username"]').fill("demo");
    await websitePage.locator('input[name="password"]').fill("wrong-password");
    await websitePage.getByRole("button", { name: /sign in/i }).click();
    await waitFor(
      async () => (await websitePage.locator("text=Invalid credentials").count()) > 0,
      30000,
      "login failure message"
    );

    const browserScreenshotPath = path.join(artifactsRoot, `${outputFolder}-browser.png`);
    await websitePage.screenshot({ path: browserScreenshotPath, fullPage: false });
    await browser.close();

    const liveBuildAuditBaseline = readAuditEntries().length;
    await clickButtonByText(page, "Agent");
    await sleep(500);
    await clickButtonByText(page, "Start Live Build");
    await waitFor(
      async () => {
        return readAuditEntries()
          .slice(liveBuildAuditBaseline)
          .some((entry) => String(entry.action || "") === "agent.run_cmd" && JSON.stringify(entry.detail || {}).includes("git status --short"));
      },
      45000,
      "live build command audit"
    );
    await clickButtonByText(page, "Stop Live Build");

    const audit = readAuditEntries();
    const relevantAudit = audit.filter((entry) => {
      const action = String(entry?.action || "");
      const detail = JSON.stringify(entry?.detail || {});
      return (
        action.startsWith("llm.") ||
        action.startsWith("agent.") ||
        action.startsWith("files.write") ||
        (action === "files.write" && detail.includes(outputFolder)) ||
        detail.includes(outputFolder)
      );
    });

    const report = {
      ok: true,
      workspaceRoot,
      outputFolder,
      outputRoot,
      previewUrl: preview.url,
      screenshotPath: screenshot.path,
      browserScreenshotPath,
      llmConfig: {
        provider: llmConfig.provider,
        baseUrl: llmConfig.baseUrl,
        model: llmConfig.model
      },
      streamProbe: String(streamProbe || "").slice(0, 220),
      diagnosticsSummary: {
        title: browserState.snapshot?.title || "",
        domButtons: diagnostics?.domSummary?.counts?.buttons || 0,
        domInputs: diagnostics?.domSummary?.counts?.inputs || 0
      },
      generatedFiles: expectedPaths,
      auditEvidenceCount: relevantAudit.length,
      auditEvidenceTail: relevantAudit.slice(-20)
    };

    await writeFile(path.join(artifactsRoot, "real-model-site-report.json"), JSON.stringify(report, null, 2), "utf8");
    console.log(JSON.stringify(report, null, 2));

    await page.evaluate(async () => {
      await window.lumen.preview.stop();
      await window.lumen.preview.browserClose();
    });
  } finally {
    if (approveTimer) clearInterval(approveTimer);
    await app.close().catch(() => {});
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.stack || error.message : String(error);
  console.error(message);
  process.exitCode = 1;
});
