/* eslint-env node */
/* global document, Event */
import assert from "node:assert/strict";
import path from "node:path";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import { _electron as playwrightElectron } from "playwright-core";

const require = createRequire(import.meta.url);
const electronBinary = require("electron");

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(scriptDir, "..");
const appEntry = path.join(desktopDir, "electron", "main.cjs");
const workspaceRoot = "G:\\Test";
const siteVariant = process.env.LUMEN_SITE_VARIANT || "landing";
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

async function runPromptAndApply(page, promptText, timeoutMs = 4 * 60 * 1000) {
  let lastError = null;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      await clickButtonByText(page, "Agent");
      await setReasoningLow(page);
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
          messages: [{ role: "user", content: "Reply exactly: REAL_MODEL_STREAM_OK" }]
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
  const artifactsRoot = path.join(desktopDir, ".cache", "real-model-run");
  await mkdir(artifactsRoot, { recursive: true });

  const folderToken = new Date().toISOString().replace(/[-:TZ.]/g, "").slice(0, 14);
  const outputFolder = `agent-real-site-${siteVariant}-${folderToken}`;
  const outputRoot = path.join(workspaceRoot, outputFolder);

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
        permissionPreset: "trusted_workspace_profile",
        agentProfile: "nemoclaw",
        helperTaskPreset: "terminal_first",
        helperEnabled: true,
        helperUsesMainConnection: true
      });
    }, { root: workspaceRoot });

    const settings = await page.evaluate(async () => await window.lumen.settings.load());
    const llmConfig = {
      provider: settings.provider,
      baseUrl: settings.baseUrl,
      model: settings.model,
      apiKey: settings.apiKey || ""
    };
    const connectivity = await page.evaluate(async (cfg) => await window.lumen.llm.test(cfg), llmConfig);
    if (!connectivity?.ok) {
      throw new Error(`LLM connection failed: ${connectivity?.error || "unknown error"}`);
    }

    const streamProbe = await runStreamProbe(page, llmConfig);
    assert(
      String(streamProbe || "").toUpperCase().includes("REAL_MODEL_STREAM_OK"),
      `Unexpected stream probe response: ${String(streamProbe || "").slice(0, 180)}`
    );

    approveTimer = setInterval(() => {
      void clickButtonByText(page, "Approve Action").catch(() => {});
      void clickButtonByText(page, "Approve").catch(() => {});
    }, 300);

    const landingSpec = {
      prompts: [
        [
          `Update file "${outputFolder}/index.html".`,
          "If missing, create it.",
          "Make a concise one-page landing for turning ideas into money.",
          "Include hero, CTA buttons, pricing section, FAQ section, and calculator form shell.",
          "Return implementation only."
        ].join(" "),
        [
          `Update file "${outputFolder}/styles.css".`,
          "If missing, create it.",
          "Write concise responsive styling for dark dense modern layout.",
          "Style calculator and CTA sections clearly."
        ].join(" "),
        [
          `Update file "${outputFolder}/app.js".`,
          "If missing, create it.",
          "Add concise interactions for CTA messages and revenue calculator output.",
          "Use plain JavaScript."
        ].join(" ")
      ],
      expectedPaths: ["index.html", "styles.css", "app.js"],
      thresholds: { index: 700, css: 400, js: 200 }
    };

    const largeSpec = {
      prompts: [
        [
          `Update file "${outputFolder}/index.html".`,
          "If missing, create it.",
          "Build a larger multi-section website for turning ideas into money.",
          "Include a dense hero, metrics row, idea validator, pricing plans, calculator, lead capture, case studies, FAQ, and footer.",
          "Use semantic HTML with accessible controls and clear sections."
        ].join(" "),
        [
          `Update file "${outputFolder}/styles.css".`,
          "If missing, create it.",
          "Write polished responsive styling for a premium dark dashboard-like marketing site.",
          "Include card layouts, subtle gradients, sticky nav, and mobile-friendly spacing."
        ].join(" "),
        [
          `Update file "${outputFolder}/app.js".`,
          "If missing, create it.",
          "Add richer interactions: live idea scoring, revenue estimate updates, CTA copy buttons, and localStorage form persistence.",
          "Use plain JavaScript and keep behavior offline."
        ].join(" "),
        [
          `Update file "${outputFolder}/data.js".`,
          "If missing, create it.",
          "Export a small data object with sample ideas, pricing, and case study copy used by app.js.",
          "Keep it simple and plain JavaScript."
        ].join(" ")
      ],
      expectedPaths: ["index.html", "styles.css", "app.js", "data.js"],
      thresholds: { index: 1400, css: 900, js: 650, data: 150 }
    };

    const siteSpec = siteVariant === "large" ? largeSpec : landingSpec;

    for (const prompt of siteSpec.prompts) {
      await runPromptAndApply(page, prompt);
    }

    const expectedPaths = siteSpec.expectedPaths.map((relativePath) => path.join(outputRoot, relativePath));
    for (const filePath of expectedPaths) {
      await waitFor(async () => existsSync(filePath), 120000, `generated file ${filePath}`);
    }

    const indexContent = await readFile(path.join(outputRoot, "index.html"), "utf8");
    const cssContent = await readFile(path.join(outputRoot, "styles.css"), "utf8");
    const jsContent = await readFile(path.join(outputRoot, "app.js"), "utf8");

    assert(indexContent.length > siteSpec.thresholds.index, "Generated index.html too small; likely no real generation.");
    assert(cssContent.length > siteSpec.thresholds.css, "Generated styles.css too small; likely no real generation.");
    assert(jsContent.length > siteSpec.thresholds.js, "Generated app.js too small; likely no real generation.");

    if (siteVariant === "large") {
      const dataContent = await readFile(path.join(outputRoot, "data.js"), "utf8");
      assert(dataContent.length > siteSpec.thresholds.data, "Generated data.js too small; likely no real generation.");
    }

    const preview = await page.evaluate(
      async ({ targetPath }) =>
        await window.lumen.preview.start({
          path: targetPath,
          entry: "index.html",
          source: "agent",
          preset: "full_local_workspace",
          approved: true
        }),
      { targetPath: outputRoot }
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
