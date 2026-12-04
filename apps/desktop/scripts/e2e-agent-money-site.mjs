/* eslint-env node */
/* global document */
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";

import { _electron as playwrightElectron } from "playwright-core";

const require = createRequire(import.meta.url);
const electronBinary = require("electron");

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(scriptDir, "..");
const appEntry = path.join(desktopDir, "electron", "main.cjs");
const workspaceRoot = "G:\\Test";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeoutMs, label) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (await predicate()) return;
    await sleep(200);
  }
  throw new Error(`Timed out waiting for ${label} (${timeoutMs}ms)`);
}

function normalizePrompt(messages) {
  return (Array.isArray(messages) ? messages : [])
    .map((message) => String(message?.content || ""))
    .join("\n\n");
}

function streamBodyFor(messages) {
  const prompt = normalizePrompt(messages);
  if (prompt.includes("You are Lumen helper planner.")) {
    return JSON.stringify([
      "Inspect current workspace state",
      "Generate full website files",
      "Run quick runtime check",
      "Propose patch and wait for apply"
    ]);
  }
  if (prompt.includes("You are Lumen objective planner.")) {
    return JSON.stringify([
      "Create a conversion-focused landing page",
      "Add styling and interaction scripts",
      "Run command verification"
    ]);
  }
  if (prompt.includes("You are Lumen helper runtime analyzer.")) {
    return "- Runtime looks healthy\n- Proceed to apply";
  }
  if (prompt.includes("Reply with: pong")) {
    return "pong";
  }
  if (prompt.includes("You are Lumen IDE autonomous planner.")) {
    return JSON.stringify([
      {
        type: "list_dir",
        path: ".",
        reason: "Inspect workspace files"
      },
      {
        type: "write_file",
        path: "index.html",
        reason: "Create main website page",
        content:
          "<!doctype html>\n<html lang=\"en\">\n<head>\n  <meta charset=\"UTF-8\" />\n  <meta name=\"viewport\" content=\"width=device-width, initial-scale=1.0\" />\n  <title>Idea2Money - Turn Ideas Into Revenue</title>\n  <link rel=\"stylesheet\" href=\"styles.css\" />\n</head>\n<body>\n  <header class=\"hero\">\n    <nav class=\"nav\">\n      <div class=\"brand\">Idea2Money</div>\n      <button id=\"startNow\" class=\"btn btn-primary\">Start Building</button>\n    </nav>\n    <div class=\"hero-content\">\n      <p class=\"eyebrow\">Launch in days, not months</p>\n      <h1>Turn your idea into a profitable digital product.</h1>\n      <p class=\"sub\">Validate demand, generate your build plan, and ship with confidence from one focused workflow.</p>\n      <div class=\"hero-actions\">\n        <button id=\"planBtn\" class=\"btn btn-primary\">Generate My Plan</button>\n        <button id=\"proofBtn\" class=\"btn btn-secondary\">See Proof</button>\n      </div>\n      <div id=\"planResult\" class=\"result\">Pick an idea and click Generate My Plan.</div>\n    </div>\n  </header>\n\n  <main class=\"content\">\n    <section class=\"card grid-2\">\n      <div>\n        <h2>Revenue Estimator</h2>\n        <p>Estimate monthly recurring revenue from your first cohort.</p>\n      </div>\n      <div class=\"form-grid\">\n        <label>Monthly visitors<input id=\"visitors\" type=\"number\" value=\"5000\" /></label>\n        <label>Conversion rate %<input id=\"conversion\" type=\"number\" value=\"2\" step=\"0.1\" /></label>\n        <label>Average price ($)<input id=\"price\" type=\"number\" value=\"29\" /></label>\n        <button id=\"calcBtn\" class=\"btn btn-primary\">Calculate</button>\n        <div id=\"mrrResult\" class=\"metric\">Estimated MRR: $2,900</div>\n      </div>\n    </section>\n\n    <section class=\"card\">\n      <h2>What you get</h2>\n      <ul class=\"features\">\n        <li>AI-assisted product plan from idea to launch</li>\n        <li>Positioning and offer design that converts</li>\n        <li>Execution checklist and launch timeline</li>\n      </ul>\n    </section>\n  </main>\n\n  <script src=\"app.js\"></script>\n</body>\n</html>\n"
      },
      {
        type: "write_file",
        path: "styles.css",
        reason: "Add compact modern styling",
        content:
          ":root {\n  --bg: #090e19;\n  --panel: #111a2a;\n  --text: #dbe8ff;\n  --muted: #9fb3d8;\n  --primary: #20d3a7;\n  --primary-dark: #18b68f;\n  --border: #21324d;\n}\n* { box-sizing: border-box; }\nbody {\n  margin: 0;\n  font-family: \"Segoe UI\", \"Inter\", sans-serif;\n  color: var(--text);\n  background: radial-gradient(circle at 10% 10%, #122038 0%, var(--bg) 45%);\n}\n.hero { padding: 20px 24px 32px; border-bottom: 1px solid var(--border); }\n.nav { display: flex; justify-content: space-between; align-items: center; }\n.brand { font-weight: 700; letter-spacing: 0.4px; }\n.hero-content { max-width: 760px; margin-top: 22px; }\n.eyebrow { color: var(--primary); font-size: 13px; margin: 0 0 10px; }\nh1 { font-size: 38px; line-height: 1.15; margin: 0 0 10px; }\n.sub { color: var(--muted); max-width: 640px; margin: 0 0 18px; }\n.hero-actions { display: flex; gap: 10px; }\n.btn { border: 1px solid var(--border); border-radius: 10px; padding: 10px 14px; cursor: pointer; font-weight: 600; }\n.btn-primary { background: var(--primary); color: #032016; border-color: var(--primary); }\n.btn-primary:hover { background: var(--primary-dark); }\n.btn-secondary { background: transparent; color: var(--text); }\n.result { margin-top: 12px; color: var(--muted); }\n.content { max-width: 980px; margin: 0 auto; padding: 22px; display: grid; gap: 16px; }\n.card { background: var(--panel); border: 1px solid var(--border); border-radius: 14px; padding: 18px; }\n.grid-2 { display: grid; grid-template-columns: 1.1fr 1fr; gap: 16px; }\n.form-grid { display: grid; gap: 10px; }\nlabel { display: grid; gap: 6px; font-size: 13px; color: var(--muted); }\ninput { width: 100%; border: 1px solid var(--border); background: #0d1524; color: var(--text); border-radius: 8px; padding: 9px; }\n.metric { margin-top: 4px; font-weight: 700; color: var(--primary); }\n.features { margin: 0; padding-left: 18px; display: grid; gap: 8px; color: var(--muted); }\n@media (max-width: 860px) {\n  h1 { font-size: 30px; }\n  .grid-2 { grid-template-columns: 1fr; }\n}\n"
      },
      {
        type: "write_file",
        path: "app.js",
        reason: "Add interaction logic",
        content:
          "const plans = [\n  \"Validate audience pain with a 1-page waitlist and 3 interviews.\",\n  \"Ship a paid MVP in 14 days with one core feature and onboarding email.\",\n  \"Run a 7-day launch sprint across short-form content + partner outreach.\"\n];\n\nconst planResult = document.getElementById('planResult');\nconst planBtn = document.getElementById('planBtn');\nconst proofBtn = document.getElementById('proofBtn');\nconst calcBtn = document.getElementById('calcBtn');\nconst mrrResult = document.getElementById('mrrResult');\n\nplanBtn?.addEventListener('click', () => {\n  const index = Math.floor(Math.random() * plans.length);\n  planResult.textContent = plans[index];\n});\n\nproofBtn?.addEventListener('click', () => {\n  planResult.textContent = 'Recent users reached first paying customer in under 21 days.';\n});\n\ncalcBtn?.addEventListener('click', () => {\n  const visitors = Number(document.getElementById('visitors')?.value || 0);\n  const conversion = Number(document.getElementById('conversion')?.value || 0);\n  const price = Number(document.getElementById('price')?.value || 0);\n  const mrr = Math.round(visitors * (conversion / 100) * price);\n  mrrResult.textContent = `Estimated MRR: $${mrr.toLocaleString()}`;\n});\n"
      },
      {
        type: "run_cmd",
        command: "node -v",
        reason: "Verify runtime availability"
      }
    ]);
  }
  return "[]";
}

async function readRequestBody(request) {
  return await new Promise((resolve) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk.toString();
    });
    request.on("end", () => resolve(body));
  });
}

async function createMockLlmServer() {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const requestUrl = new URL(req.url || "/", "http://127.0.0.1");
    if (req.method === "GET" && requestUrl.pathname === "/v1/models") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ data: [{ id: "lumen-main" }, { id: "lumen-helper" }] }));
      return;
    }

    if (req.method === "POST" && requestUrl.pathname === "/v1/chat/completions") {
      const raw = await readRequestBody(req);
      const payload = JSON.parse(raw || "{}");
      const stream = Boolean(payload.stream);
      const model = String(payload.model || "");
      requests.push({
        at: new Date().toISOString(),
        stream,
        model,
        prompt: normalizePrompt(payload.messages)
      });

      const content = streamBodyFor(payload.messages || []);
      if (!stream) {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(
          JSON.stringify({
            id: "chatcmpl-money-site",
            object: "chat.completion",
            choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content } }]
          })
        );
        return;
      }

      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-store",
        Connection: "keep-alive"
      });
      const chunks = content.match(/.{1,30}/g) || [content];
      for (const chunk of chunks) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: chunk } }] })}\n\n`);
      }
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: "Not found" }));
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Could not resolve mock model server address.");
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requests,
    close: async () => {
      await new Promise((resolve) => server.close(() => resolve()));
    }
  };
}

async function ensureWorkspaceSeed() {
  await mkdir(workspaceRoot, { recursive: true });
  const packageJsonPath = path.join(workspaceRoot, "package.json");
  if (!existsSync(packageJsonPath)) {
    await writeFile(
      packageJsonPath,
      JSON.stringify(
        {
          name: "lumen-test-workspace",
          private: true,
          version: "0.0.1",
          scripts: {
            dev: "node dev-server.cjs"
          }
        },
        null,
        2
      ),
      "utf8"
    );
  }
  const serverPath = path.join(workspaceRoot, "dev-server.cjs");
  if (!existsSync(serverPath)) {
    await writeFile(
      serverPath,
      [
        "const http = require('node:http');",
        "const fs = require('node:fs');",
        "const path = require('node:path');",
        "const root = process.cwd();",
        "const server = http.createServer((_req, res) => {",
        "  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');",
        "  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });",
        "  res.end(html);",
        "});",
        "server.listen(4173, '127.0.0.1', () => console.log('http://127.0.0.1:4173'));"
      ].join("\n"),
      "utf8"
    );
  }
}

async function clickButtonByText(page, text) {
  await page.evaluate((targetText) => {
    const candidates = Array.from(document.querySelectorAll("button"));
    const match = candidates.find((button) => button.textContent?.trim() === targetText && !button.disabled);
    if (!match) {
      throw new Error(`Button not ready: ${targetText}`);
    }
    match.click();
  }, text);
}

async function main() {
  await ensureWorkspaceSeed();
  const runRoot = path.join(desktopDir, ".cache", "money-site-run");
  const appDataRoot = path.join(runRoot, "appdata");
  const artifactsRoot = path.join(runRoot, "artifacts");
  await rm(runRoot, { recursive: true, force: true }).catch(() => {});
  await mkdir(appDataRoot, { recursive: true });
  await mkdir(artifactsRoot, { recursive: true });

  const mockLlm = await createMockLlmServer();
  const electronApp = await playwrightElectron.launch({
    executablePath: electronBinary,
    args: [appEntry],
    env: {
      ...process.env,
      APPDATA: appDataRoot,
      LOCALAPPDATA: appDataRoot,
      ELECTRON_ENABLE_LOGGING: "0"
    }
  });

  let approveTimer = null;
  try {
    const page = await electronApp.firstWindow();
    page.on("dialog", (dialog) => {
      dialog.accept().catch(() => {});
    });
    await page.waitForLoadState("domcontentloaded");
    await page.waitForFunction(() => Boolean(window.lumen?.workspace), null, { timeout: 30000 });
    await page.evaluate(() => {
      window.confirm = () => true;
    });

    approveTimer = setInterval(() => {
      void clickButtonByText(page, "Approve Action").catch(() => {});
      void clickButtonByText(page, "Approve").catch(() => {});
    }, 250);

    await page.evaluate(
      async ({ root, baseUrl }) => {
        await window.lumen.workspace.setRoot({ root, source: "money_site_e2e" });
        const current = await window.lumen.settings.load();
        await window.lumen.settings.save({
          ...current,
          provider: "custom",
          baseUrl,
          model: "lumen-main",
          apiKey: "",
          helperEnabled: true,
          helperUsesMainConnection: true,
          helperProvider: "custom",
          helperBaseUrl: baseUrl,
          helperModel: "lumen-helper",
          helperApiKey: "",
          onlineMode: false,
          permissionPreset: "full_local_workspace",
          lowResourceMode: false
        });
      },
      { root: workspaceRoot, baseUrl: mockLlm.baseUrl }
    );

    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => Boolean(window.lumen?.workspace), null, { timeout: 30000 });
    await page.evaluate(async ({ root }) => {
      window.confirm = () => true;
      await window.lumen.workspace.setRoot({ root, source: "money_site_e2e_reload" });
    }, { root: workspaceRoot });

    await clickButtonByText(page, "Agent");
    await page.locator("#agent-prompt").fill(
      "Build a high-converting website that helps users turn ideas into money. Create full HTML/CSS/JS with revenue estimator and clear CTA."
    );
    await clickButtonByText(page, "Run Agent");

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
      180000,
      "agent apply proposal"
    );

    await clickButtonByText(page, "Apply Selected");

    const expectedFiles = [path.join(workspaceRoot, "index.html"), path.join(workspaceRoot, "styles.css"), path.join(workspaceRoot, "app.js")];
    for (const file of expectedFiles) {
      await waitFor(async () => existsSync(file), 30000, `file ${file}`);
    }
    const html = await readFile(path.join(workspaceRoot, "index.html"), "utf8");
    assert(html.includes("Idea2Money"), "Generated page should contain Idea2Money branding.");

    const terminal = await page.evaluate(() => window.lumen.terminal.create({ cols: 110, rows: 30 }));
    const preview = await page.evaluate(
      async ({ terminalId, root }) =>
        await window.lumen.preview.startProject({
          terminalId,
          path: root,
          url: "http://127.0.0.1:4173",
          port: 4173,
          source: "agent",
          preset: "full_local_workspace",
          approved: true
        }),
      { terminalId: terminal.id, root: workspaceRoot }
    );
    assert(preview.running, "Preview should be running.");

    const connected = await page.evaluate(
      async ({ url }) =>
        await window.lumen.preview.browserConnect({
          url,
          source: "agent",
          preset: "full_local_workspace",
          approved: true
        }),
      { url: preview.url }
    );
    assert(connected.connected, "Preview browser should connect.");

    await page.evaluate(async () => {
      await window.lumen.preview.browserType({
        selector: "#visitors",
        text: "12000",
        source: "agent",
        preset: "full_local_workspace",
        approved: true
      });
      await window.lumen.preview.browserType({
        selector: "#conversion",
        text: "3.5",
        source: "agent",
        preset: "full_local_workspace",
        approved: true
      });
      await window.lumen.preview.browserType({
        selector: "#price",
        text: "39",
        source: "agent",
        preset: "full_local_workspace",
        approved: true
      });
      await window.lumen.preview.browserClick({
        selector: "#calcBtn",
        source: "agent",
        preset: "full_local_workspace",
        approved: true
      });
    });

    const diagnostics = await page.evaluate(
      async () =>
        await window.lumen.preview.browserDiagnostics({
          includeDom: true,
          limit: 25,
          source: "agent",
          preset: "full_local_workspace",
          approved: true
        })
    );
    const screenshot = await page.evaluate(
      async () =>
        await window.lumen.preview.browserScreenshot({
          fileName: "money-site-preview.png",
          source: "agent",
          preset: "full_local_workspace",
          approved: true
        })
    );
    assert((diagnostics.domSummary?.counts?.buttons || 0) >= 2, "Expected page interactions to be present.");
    assert(existsSync(screenshot.path), "Preview screenshot should exist.");

    const report = {
      ok: true,
      workspaceRoot,
      previewUrl: preview.url,
      screenshotPath: screenshot.path,
      artifactsRoot,
      helperRequests: mockLlm.requests.filter((entry) => entry.stream && entry.model === "lumen-helper").length,
      mainRequests: mockLlm.requests.filter((entry) => entry.stream && entry.model === "lumen-main").length
    };

    await writeFile(path.join(artifactsRoot, "money-site-report.json"), JSON.stringify(report, null, 2), "utf8");
    console.log(JSON.stringify(report, null, 2));
  } finally {
    if (approveTimer) clearInterval(approveTimer);
    await electronApp.close().catch(() => {});
    await mockLlm.close().catch(() => {});
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.stack || error.message : String(error);
  console.error(message);
  process.exitCode = 1;
});
