import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { applyPatch, formatPatch, parsePatch, type ParsedDiff } from "diff";

import {
  buildDiff,
  deriveRecoverySuggestions,
  extractActionsFromText,
  fallbackActions,
  permissionForAction,
  redactSecrets,
  runAutonomousLoop,
  type AgentAction,
  type PermissionRequirement
} from "@lumen/core-agent";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/modal";
import { Textarea } from "@/components/ui/textarea";
import { applyActionResultsToTaskGraph, createExecutionTaskGraph } from "@/engines/agentEngine";
import { liveBuildLoopIntervalMs } from "@/engines/runtimeEngine";
import { formatTrustPreset } from "@/engines/trustEngine";
import { createTimelineEntry, timelineFromAudit } from "@/lib/timeline";
import { useAppStore } from "@/state/useAppStore";

type AgentPanelProps = {
  refreshTree: () => Promise<void>;
  openFile: (path: string) => Promise<void>;
};

type ChatLine = {
  id: string;
  role: "user" | "assistant" | "system";
  text: string;
  meta?: {
    reasoning?: ReasoningLevel;
    model?: string;
  };
};

type ApprovalRequest = {
  action: AgentAction;
  requirement: PermissionRequirement;
};

type ReasoningLevel = "low" | "medium" | "high" | "extra_high";

type RelatedFileContext = {
  path: string;
  content: string;
};

type DirectEditResult = {
  pendingChange: {
    id: string;
    type: "write";
    path: string;
    previousContent: string;
    nextContent: string;
    existedBefore: boolean;
    diff: string;
  };
  summary: string;
  relatedPaths: string[];
};

type HunkMeta = {
  id: string;
  header: string;
  added: number;
  removed: number;
  preview: string;
};

type HelperTask = "terminal_summary" | "action_extraction" | "mini_plan" | "selector_candidates" | "transcript_compress";

const HELPER_TASKS: HelperTask[] = [
  "terminal_summary",
  "action_extraction",
  "mini_plan",
  "selector_candidates",
  "transcript_compress"
];

const PHASE_MESSAGES: Record<"understand" | "scope" | "plan" | "execute" | "verify" | "recover" | "propose" | "apply" | "summarize", string[]> = {
  understand: ["Reading the repo...", "Tracing the logic...", "Following the wires..."],
  scope: ["Lining things up...", "Mapping the surface area...", "Narrowing the target..."],
  plan: ["Brewing a plan...", "Lining things up...", "Thinking through the repo..."],
  execute: ["Stitching patches...", "Adjusting the fix...", "Sanding the edges..."],
  verify: ["Running the gauntlet...", "Checking the fix...", "Reticulating confidence..."],
  recover: ["Recovering the path...", "Re-centering the loop...", "Trying a safer branch..."],
  propose: ["Preparing a diff...", "Reviewing the patch...", "Lining up the proposal..."],
  apply: ["Applying the change...", "Committing the selected hunk...", "Landing the fix..."],
  summarize: ["Wrapping up...", "Tallying results...", "Writing the summary..."]
};

function getPhaseMessage(phase: keyof typeof PHASE_MESSAGES, tick: number) {
  const messages = PHASE_MESSAGES[phase];
  return messages[tick % messages.length] || messages[0];
}

function makeId() {
  return `${Date.now()}-${Math.floor(Math.random() * 10000)}`;
}

function fileLabel(inputPath: string) {
  return inputPath.split(/[\\/]/).filter(Boolean).at(-1) || inputPath;
}

function normalizePath(root: string, inputPath?: string) {
  if (!inputPath || inputPath === ".") return root;
  if (/^[A-Za-z]:\\/.test(inputPath) || inputPath.startsWith("/")) return inputPath;
  return `${root.replace(/[\\/]+$/, "")}\\${inputPath.replace(/^[\\/]+/, "")}`;
}

function normalizeComparablePath(inputPath: string) {
  return String(inputPath || "")
    .replace(/\//g, "\\")
    .replace(/[\\]+$/, "")
    .toLowerCase();
}

function isPathInsideWorkspace(workspacePath: string, candidatePath: string) {
  const root = normalizeComparablePath(workspacePath);
  const candidate = normalizeComparablePath(candidatePath);
  return candidate === root || candidate.startsWith(`${root}\\`);
}

function extractPathFromPrompt(goal: string) {
  const quotedMatch = goal.match(/["']([^"']+\.[A-Za-z0-9]{1,8})["']/);
  if (quotedMatch?.[1]) return quotedMatch[1];

  const pathMatch = goal.match(/([A-Za-z]:\\[^\s"'`]+|(?:[A-Za-z0-9_.-]+[\\/])*[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,8})/);
  return pathMatch?.[1] || "";
}

function extractJsonObjectText(raw: string) {
  const cleaned = raw.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  if (cleaned.startsWith("{") && cleaned.endsWith("}")) return cleaned;
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start >= 0 && end > start) return cleaned.slice(start, end + 1).trim();
  return cleaned;
}

function extractJsonArrayText(raw: string) {
  const cleaned = raw.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  if (cleaned.startsWith("[") && cleaned.endsWith("]")) return cleaned;
  const start = cleaned.indexOf("[");
  const end = cleaned.lastIndexOf("]");
  if (start >= 0 && end > start) return cleaned.slice(start, end + 1).trim();
  return cleaned;
}

function tryParseJson(raw: string) {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

function unwrapGeneratedContent(raw: string) {
  let current = raw.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  for (let i = 0; i < 3; i += 1) {
    if (!current || current === "[object Object]") return "";
    const parsed = tryParseJson(current);
    if (!parsed || typeof parsed !== "object") break;
    const candidate = parsed as Record<string, unknown>;
    if (typeof candidate.content === "string") {
      current = candidate.content.trim();
      continue;
    }
    if (candidate.content && typeof candidate.content === "object") {
      const nested = candidate.content as Record<string, unknown>;
      if (typeof nested.content === "string") {
        current = nested.content.trim();
        continue;
      }
    }
    break;
  }
  return current;
}

function isValidPackageJson(raw: string) {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const scripts = parsed.scripts as Record<string, unknown> | undefined;
    return (
      typeof parsed.name === "string" &&
      typeof parsed.main === "string" &&
      Boolean(parsed.private) &&
      scripts !== undefined &&
      typeof scripts.dev === "string" &&
      typeof scripts.start === "string"
    );
  } catch {
    return false;
  }
}

function isValidServerContent(raw: string) {
  return /http\.createServer|\/api\/login|\/api\/me|lumen_session|handleApi/i.test(raw);
}

function isValidIndexContent(raw: string) {
  return /<form[^>]+id=["']login-form["']|id=["']dashboard["']|id=["']auth-panel["']|<script[^>]+src=["']app\.js["']/i.test(
    raw
  );
}

function isValidStylesContent(raw: string) {
  return /:root|\.shell|\.panel|\.button|\.dashboard-grid/i.test(raw);
}

function isValidAppJsContent(raw: string) {
  return /requestJson|loginForm|refreshSession|\/api\/login|\/api\/me/i.test(raw);
}

function isValidReadmeContent(raw: string) {
  return /npm start|demo login|Generated by Lumen IDE/i.test(raw);
}

function fallbackPackageJson(goal: string) {
  const name = sanitizeSegment(extractGoalKeywords(goal).join("-")) || "lumen-generated-app";
  return `${JSON.stringify(
    {
      name,
      private: true,
      version: "1.0.0",
      description: "Full-stack website generated by Lumen IDE.",
      main: "server.cjs",
      scripts: {
        dev: "node server.cjs",
        start: "node server.cjs"
      },
      engines: {
        node: ">=18"
      }
    },
    null,
    2
  )}\n`;
}

function looksLikeInstructionContent(raw: string) {
  return /(?:^|\n)\s*\d+\.\s|\bopen visual studio code\b|\bcreate a new file\b|\bnavigate to http:\/\/localhost\b|\byou can customize\b|\bi hope these steps\b|\bthis code defines\b|^\s*(user request|please provide|please create|create a|build a|you are|step-by-step guide|how to|the script should|generate a|implement a|i need you to)\b/i.test(
    raw.trim()
  );
}

function fullStackFallbackContent(goal: string, filePath: string) {
  const target = fileLabel(filePath).toLowerCase();
  const scaffoldGoal = goal.trim() || "full-stack website with backend login authentication";
  const fallback = fullStackScaffoldActions(scaffoldGoal).find((action) => action.path && fileLabel(action.path).toLowerCase() === target);
  return fallback?.content || "";
}

function repairGeneratedContent(goal: string, filePath: string, rawContent: string) {
  const normalized = unwrapGeneratedContent(String(rawContent || ""));
  const label = fileLabel(filePath).toLowerCase();

  if (label === "package.json") {
    if (isValidPackageJson(normalized)) return normalized;
    const fallback = fullStackFallbackContent(goal, filePath) || fallbackPackageJson(goal);
    return fallback;
  }

  if (label === "server.cjs" && !isValidServerContent(normalized)) {
    return fullStackFallbackContent(goal, filePath) || normalized;
  }

  if (label === "index.html" && !isValidIndexContent(normalized)) {
    return fullStackFallbackContent(goal, filePath) || normalized;
  }

  if (label === "styles.css" && !isValidStylesContent(normalized)) {
    return fullStackFallbackContent(goal, filePath) || normalized;
  }

  if (label === "app.js" && !isValidAppJsContent(normalized)) {
    return fullStackFallbackContent(goal, filePath) || normalized;
  }

  if (label === "README.md" && !isValidReadmeContent(normalized)) {
    return fullStackFallbackContent(goal, filePath) || normalized;
  }

  if (!normalized || looksLikeInstructionContent(normalized)) {
    return fullStackFallbackContent(goal, filePath) || normalized;
  }

  return normalized;
}

function isExplicitFileEditRequest(goal: string) {
  return Boolean(extractPathFromPrompt(goal)) && /\b(file|path|update|edit|modify|write|replace|patch)\b/i.test(goal);
}

function isEditIntent(goal: string) {
  return /\b(edit|change|modify|update|fix|rewrite|refactor|improve|patch|add|remove|replace|rename|implement|convert|optimize|clean up)\b/i.test(goal);
}

function isReadIntent(goal: string) {
  return /\b(read|open|show|inspect|explain|review|check)\b/i.test(goal);
}

function isBuildIntent(goal: string) {
  if (isExplicitFileEditRequest(goal)) return false;
  return (
    /\b(build|create|make|generate|scaffold|develop)\b/i.test(goal) &&
    /\b(app|application|website|site|landing|dashboard|frontend|ui|web)\b/i.test(goal)
  );
}

function isPreviewIntent(goal: string) {
  return /\b(preview|run|start|launch|open|test)\b/i.test(goal) && /\b(app|project|preview|site|website|ui)\b/i.test(goal);
}

function hasBuildOutputActions(actions: AgentAction[]) {
  return actions.some((action) => action.type === "write_file" || action.type === "delete_file" || action.type === "run_cmd");
}

const GOAL_STOP_WORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "from",
  "into",
  "your",
  "have",
  "will",
  "about",
  "make",
  "build",
  "create",
  "update",
  "change",
  "file",
  "project",
  "app",
  "website"
]);

function extractGoalKeywords(goal: string) {
  const matches = goal.toLowerCase().match(/[a-z][a-z0-9_-]{2,}/g) || [];
  return Array.from(new Set(matches.filter((word) => !GOAL_STOP_WORDS.has(word)))).slice(0, 4);
}

function sanitizeSegment(value: string) {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
}

function inferScaffoldFolder(goal: string) {
  const named = goal.match(/\b(?:named|called)\s+["']?([A-Za-z0-9 _-]{2,40})["']?/i)?.[1];
  const segment = sanitizeSegment(named || "");
  if (segment) return segment;
  if (/\bwebsite|site|landing|web\b/i.test(goal)) return "lumen-website";
  return "lumen-app";
}

function defaultScaffoldActions(goal: string): AgentAction[] {
  const folder = inferScaffoldFolder(goal);
  const title = goal.trim().replace(/\s+/g, " ").slice(0, 60) || "Lumen App";

  const html = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${title}</title>
    <link rel="stylesheet" href="./styles.css" />
  </head>
  <body>
    <main class="app">
      <header class="top">
        <h1>${title}</h1>
        <p>Generated by Lumen IDE agent.</p>
      </header>
      <section class="card">
        <h2>Starter App</h2>
        <p>This offline starter is ready for edits.</p>
        <button id="ping">Test Interaction</button>
        <pre id="output">Click the button to test app.js</pre>
      </section>
    </main>
    <script src="./app.js"></script>
  </body>
</html>
`;

  const css = `:root {
  --bg: #020817;
  --panel: #0b1220;
  --line: #1f2a44;
  --text: #e2e8f0;
  --muted: #94a3b8;
  --accent: #22d3ee;
}

* { box-sizing: border-box; }
body {
  margin: 0;
  font-family: "Segoe UI", Tahoma, sans-serif;
  background: radial-gradient(1200px 600px at 20% -20%, #0f172a, var(--bg));
  color: var(--text);
}
.app {
  max-width: 960px;
  margin: 0 auto;
  padding: 24px;
}
.top h1 {
  margin: 0 0 8px;
  font-size: 1.7rem;
}
.top p {
  margin: 0 0 18px;
  color: var(--muted);
}
.card {
  background: linear-gradient(180deg, rgba(11, 18, 32, 0.95), rgba(11, 18, 32, 0.85));
  border: 1px solid var(--line);
  border-radius: 12px;
  padding: 18px;
}
button {
  border: 1px solid #1e3a8a;
  background: #0f172a;
  color: var(--text);
  border-radius: 8px;
  padding: 8px 12px;
  cursor: pointer;
}
button:hover { border-color: var(--accent); }
pre {
  margin: 12px 0 0;
  padding: 10px;
  border-radius: 8px;
  border: 1px solid var(--line);
  background: rgba(2, 6, 23, 0.7);
  white-space: pre-wrap;
}
`;

  const js = `const button = document.getElementById("ping");
const output = document.getElementById("output");

if (button && output) {
  button.addEventListener("click", () => {
    output.textContent = "App is running. Next step: ask Lumen agent for feature changes.";
  });
}
`;

  const readme = `# ${folder}

Generated by Lumen IDE agent for request:
${goal}

## Run
Open \`index.html\` in a browser.

## Files
- \`index.html\`
- \`styles.css\`
- \`app.js\`
`;

  return [
    { type: "write_file", path: `${folder}/index.html`, content: html, reason: "Create starter website shell" },
    { type: "write_file", path: `${folder}/styles.css`, content: css, reason: "Create starter styles" },
    { type: "write_file", path: `${folder}/app.js`, content: js, reason: "Create starter logic" },
    { type: "write_file", path: `${folder}/README.md`, content: readme, reason: "Create usage notes" }
  ];
}

function isFullStackBuildGoal(goal: string) {
  return /\b(full[- ]stack|backend|server|api|login|auth|signin|dashboard)\b/i.test(goal);
}

function fullStackScaffoldActions(goal: string): AgentAction[] {
  const named = goal.match(/\b(?:named|called)\s+["']?([A-Za-z0-9 _-]{2,40})["']?/i)?.[1]?.trim();
  const title = named || "Lumen Launchpad";
  const packageName = sanitizeSegment(named || "lumen-launchpad") || "lumen-launchpad";
  const serviceName = `${packageName}-api`;
  const packageJson = `{
  "name": "${packageName}",
  "private": true,
  "version": "1.0.0",
  "description": "Full-stack website generated by Lumen IDE with login and dashboard flows.",
  "main": "server.cjs",
  "scripts": {
    "dev": "node server.cjs",
    "start": "node server.cjs"
  },
  "engines": {
    "node": ">=18"
  }
}
`;
  const server = `const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const port = Number(process.env.PORT || 3000);
const rootDir = process.cwd();
const users = new Map([["demo", "demo123"]]);
const sessions = new Map();

function send(res, status, body, headers = {}) {
  res.writeHead(status, headers);
  res.end(body);
}

function sendJson(res, status, data, extraHeaders = {}) {
  send(res, status, JSON.stringify(data), {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders
  });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function parseCookies(header) {
  const cookies = new Map();
  for (const part of String(header || "").split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (!key) continue;
    cookies.set(key, rest.join("="));
  }
  return cookies;
}

function createSession(username) {
  const token = crypto.randomBytes(16).toString("hex");
  sessions.set(token, { username, createdAt: Date.now() });
  return token;
}

function getSession(req) {
  const token = parseCookies(req.headers.cookie).get("lumen_session");
  if (!token) return null;
  return sessions.get(token) || null;
}

function clearSession(req, res) {
  const token = parseCookies(req.headers.cookie).get("lumen_session");
  if (token) sessions.delete(token);
  res.setHeader("Set-Cookie", "lumen_session=; Path=/; HttpOnly; Max-Age=0; SameSite=Lax");
}

function contentTypeFor(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return (
    {
      ".html": "text/html; charset=utf-8",
      ".css": "text/css; charset=utf-8",
      ".js": "application/javascript; charset=utf-8",
      ".json": "application/json; charset=utf-8"
    }[ext] || "application/octet-stream"
  );
}

function serveStatic(req, res, pathname) {
  const relative = pathname === "/" ? "index.html" : pathname.replace(/^\\//, "");
  const filePath = path.join(rootDir, relative);
  if (!filePath.startsWith(rootDir)) {
    return send(res, 400, "Bad Request");
  }
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    return send(res, 404, "Not Found");
  }
  send(res, 200, fs.readFileSync(filePath), {
    "Content-Type": contentTypeFor(filePath),
    "Cache-Control": "no-store"
  });
}

async function handleApi(req, res, pathname) {
  if (pathname === "/api/health") {
    return sendJson(res, 200, {
      ok: true,
      service: "${serviceName}",
      mode: "local"
    });
  }

  if (pathname === "/api/me") {
    const session = getSession(req);
    if (!session) return sendJson(res, 401, { ok: false, error: "unauthorized" });
    return sendJson(res, 200, {
      ok: true,
      user: {
        username: session.username,
        plan: "Starter",
        workspace: "${title}"
      }
    });
  }

  if (pathname === "/api/login") {
    let payload = {};
    try {
      const raw = await readBody(req);
      payload = raw ? JSON.parse(raw) : {};
    } catch {
      return sendJson(res, 400, { ok: false, error: "Invalid JSON payload" });
    }

    const username = String(payload.username || "").trim();
    const password = String(payload.password || "").trim();
    if (!username || users.get(username) !== password) {
      return sendJson(res, 401, { ok: false, error: "Invalid credentials" });
    }

    const token = createSession(username);
    return sendJson(
      res,
      200,
      {
        ok: true,
        user: {
          username,
          plan: "Starter",
          workspace: "${title}"
        }
      },
      {
        "Set-Cookie": \`lumen_session=\${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400\`
      }
    );
  }

  if (pathname === "/api/logout") {
    clearSession(req, res);
    return sendJson(res, 200, { ok: true });
  }

  return sendJson(res, 404, { ok: false, error: "Not found" });
}

const server = http.createServer((req, res) => {
  const requestUrl = new URL(req.url || "/", "http://127.0.0.1");
  if (requestUrl.pathname.startsWith("/api/")) {
    handleApi(req, res, requestUrl.pathname).catch((error) => {
      console.error(error);
      sendJson(res, 500, { ok: false, error: "Internal server error" });
    });
    return;
  }

  serveStatic(req, res, requestUrl.pathname);
});

server.listen(port, "127.0.0.1", () => {
  console.log(\`${title} running on http://127.0.0.1:\${port}/\`);
});
`;
  const html = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${title}</title>
    <link rel="stylesheet" href="styles.css" />
  </head>
  <body>
    <main class="shell">
      <section class="hero card">
        <div class="eyebrow">Local-first product shell</div>
        <h1>Turn ideas into shipped products with one front end and one backend.</h1>
        <p class="lede">
          ${title} is a dependency-free starter generated by the Lumen agent. It includes a real login flow,
          health checks, and a dashboard state you can host immediately.
        </p>
        <div class="stats">
          <div class="stat">
            <span class="stat-label">Backend</span>
            <span class="stat-value" id="health-state">Checking...</span>
          </div>
          <div class="stat">
            <span class="stat-label">User</span>
            <span class="stat-value" id="user-state">Guest</span>
          </div>
          <div class="stat">
            <span class="stat-label">Port</span>
            <span class="stat-value">3000</span>
          </div>
        </div>
        <div class="feature-grid">
          <article class="feature">
            <span class="mini-title">Live auth</span>
            <strong>Cookie-backed session</strong>
            <p>Login state is checked against the backend, not mocked in the browser.</p>
          </article>
          <article class="feature">
            <span class="mini-title">Deployment</span>
            <strong>Single process footprint</strong>
            <p>One Node process serves the frontend and the API, which keeps hosting simple.</p>
          </article>
        </div>
      </section>

      <section class="panel card" id="auth-panel">
        <div class="panel-header">
          <div>
            <div class="eyebrow">Access</div>
            <h2>Sign in to the dashboard</h2>
          </div>
          <span class="badge" id="session-badge">Not signed in</span>
        </div>
        <form id="login-form" class="form">
          <label>
            <span>Username</span>
            <input name="username" type="text" value="demo" autocomplete="username" required />
          </label>
          <label>
            <span>Password</span>
            <input name="password" type="password" value="demo123" autocomplete="current-password" required />
          </label>
          <p class="error" id="login-error" role="status" aria-live="polite"></p>
          <button type="submit" class="button primary">Sign in</button>
          <p class="hint">Demo credentials: <strong>demo</strong> / <strong>demo123</strong></p>
        </form>
      </section>

      <section class="panel card dashboard hidden" id="dashboard">
        <div class="panel-header">
          <div>
            <div class="eyebrow">Authenticated</div>
            <h2>Welcome back, <span id="dashboard-user">demo</span></h2>
          </div>
          <button id="logout-button" class="button ghost" type="button">Log out</button>
        </div>
        <div class="dashboard-grid">
          <article class="mini-card">
            <span class="mini-title">Today</span>
            <strong>Launch the next feature</strong>
            <p>Use this shell as the base for pricing, onboarding, billing, or user settings.</p>
          </article>
          <article class="mini-card">
            <span class="mini-title">Backend</span>
            <strong>Health and session routes</strong>
            <p>The API already exposes health, login, logout, and session introspection endpoints.</p>
          </article>
          <article class="mini-card">
            <span class="mini-title">Hosting</span>
            <strong>Ready for a server</strong>
            <p>Upload the folder, run <code>npm start</code>, and point your reverse proxy at port 3000.</p>
          </article>
        </div>
      </section>
    </main>
    <script src="app.js"></script>
  </body>
</html>
`;
  const css = `:root {
  color-scheme: dark;
  --bg: #050816;
  --panel: rgba(12, 18, 35, 0.92);
  --line: rgba(148, 163, 184, 0.18);
  --text: #e5eefc;
  --muted: #94a3b8;
  --accent: #7dd3fc;
  --good: #34d399;
  --bad: #fb7185;
  --shadow: 0 24px 90px rgba(2, 6, 23, 0.55);
}

* {
  box-sizing: border-box;
}

body {
  margin: 0;
  font-family: "Segoe UI", system-ui, sans-serif;
  background: linear-gradient(180deg, #020617 0%, var(--bg) 100%);
  color: var(--text);
}

.shell {
  width: min(1240px, calc(100vw - 32px));
  margin: 0 auto;
  padding: 32px 0 56px;
  display: grid;
  grid-template-columns: minmax(0, 1.35fr) minmax(340px, 0.95fr);
  gap: 20px;
}

.card {
  background: linear-gradient(180deg, rgba(17, 24, 39, 0.86), rgba(8, 15, 29, 0.92));
  border: 1px solid var(--line);
  box-shadow: var(--shadow);
  backdrop-filter: blur(16px);
  border-radius: 24px;
}

.hero,
.panel {
  padding: 24px;
}

.hero h1 {
  margin: 0 0 16px;
  font-size: clamp(2.4rem, 4vw, 4.4rem);
  line-height: 0.97;
  letter-spacing: -0.05em;
  max-width: 11ch;
}

.lede,
.feature p,
.mini-card p,
.hint {
  color: var(--muted);
  line-height: 1.65;
}

.stats,
.dashboard-grid,
.feature-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px;
}

.feature-grid {
  margin-top: 18px;
  grid-template-columns: repeat(2, minmax(0, 1fr));
}

.stat,
.feature,
.mini-card {
  padding: 14px;
  border-radius: 18px;
  border: 1px solid rgba(148, 163, 184, 0.14);
  background: rgba(2, 6, 23, 0.28);
}

.stat-value,
.feature strong,
.mini-card strong {
  display: block;
  margin-top: 8px;
}

.stat-label,
.mini-title,
.eyebrow {
  display: block;
  color: var(--muted);
  text-transform: uppercase;
  letter-spacing: 0.14em;
  font-size: 11px;
  font-weight: 700;
}

.panel-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  margin-bottom: 16px;
}

.button {
  border: 0;
  border-radius: 14px;
  padding: 12px 15px;
  font: inherit;
  font-weight: 700;
  cursor: pointer;
}

.button.primary {
  background: linear-gradient(135deg, #22d3ee, #60a5fa);
  color: #03111f;
}

.button.ghost {
  background: rgba(255, 255, 255, 0.02);
  border: 1px solid rgba(148, 163, 184, 0.2);
  color: var(--text);
}

.form {
  display: grid;
  gap: 14px;
}

.form label {
  display: grid;
  gap: 6px;
}

.form input {
  width: 100%;
  border: 1px solid rgba(148, 163, 184, 0.18);
  border-radius: 14px;
  background: rgba(2, 6, 23, 0.46);
  color: var(--text);
  padding: 13px 14px;
  font: inherit;
}

.hidden {
  display: none;
}

.badge {
  padding: 8px 11px;
  border-radius: 999px;
  border: 1px solid rgba(125, 211, 252, 0.25);
  background: rgba(34, 211, 238, 0.08);
  color: var(--accent);
  font-size: 12px;
  font-weight: 700;
}

.error {
  min-height: 1.25em;
  color: var(--bad);
}

code {
  padding: 0.15rem 0.35rem;
  border-radius: 8px;
  border: 1px solid rgba(148, 163, 184, 0.16);
  background: rgba(2, 6, 23, 0.46);
  color: #bfdbfe;
}

@media (max-width: 960px) {
  .shell {
    grid-template-columns: 1fr;
    width: min(100vw - 24px, 760px);
  }

  .stats,
  .dashboard-grid,
  .feature-grid {
    grid-template-columns: 1fr;
  }
}
`;
  const js = `const loginForm = document.getElementById("login-form");
const loginError = document.getElementById("login-error");
const sessionBadge = document.getElementById("session-badge");
const healthState = document.getElementById("health-state");
const userState = document.getElementById("user-state");
const dashboard = document.getElementById("dashboard");
const authPanel = document.getElementById("auth-panel");
const dashboardUser = document.getElementById("dashboard-user");
const logoutButton = document.getElementById("logout-button");

function setStatus(text, kind = "neutral") {
  healthState.textContent = text;
  healthState.style.color = kind === "good" ? "var(--good)" : kind === "bad" ? "var(--bad)" : "var(--text)";
}

function setAuthed(user) {
  userState.textContent = user.username;
  sessionBadge.textContent = "Signed in";
  dashboardUser.textContent = user.username;
  dashboard.classList.remove("hidden");
  authPanel.classList.add("hidden");
}

function setGuest() {
  userState.textContent = "Guest";
  sessionBadge.textContent = "Not signed in";
  dashboard.classList.add("hidden");
  authPanel.classList.remove("hidden");
}

async function requestJson(url, options = {}) {
  const response = await fetch(url, {
    headers: {
      "Content-Type": "application/json",
      ...(options.headers || {})
    },
    ...options
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(payload.error || payload.message || \`Request failed (\${response.status})\`);
  }
  return payload;
}

async function refreshSession() {
  try {
    setStatus("Checking session...");
    const payload = await requestJson("/api/me", { method: "GET" });
    setAuthed(payload.user);
    setStatus("Connected", "good");
  } catch {
    setGuest();
    setStatus("Ready for login", "good");
  }
}

loginForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  loginError.textContent = "";
  const formData = new FormData(loginForm);
  const username = String(formData.get("username") || "").trim();
  const password = String(formData.get("password") || "").trim();

  try {
    setStatus("Signing in...");
    const payload = await requestJson("/api/login", {
      method: "POST",
      body: JSON.stringify({ username, password })
    });
    setAuthed(payload.user);
    setStatus(\`Welcome, \${payload.user.username}\`, "good");
  } catch (error) {
    loginError.textContent = error instanceof Error ? error.message : "Login failed";
    setStatus("Login failed", "bad");
  }
});

logoutButton.addEventListener("click", async () => {
  try {
    await requestJson("/api/logout", {
      method: "POST",
      body: "{}"
    });
    setGuest();
    setStatus("Logged out", "good");
  } catch (error) {
    loginError.textContent = error instanceof Error ? error.message : "Logout failed";
  }
});

requestJson("/api/health", { method: "GET" })
  .then((health) => setStatus(health.ok ? "Backend online" : "Backend offline", health.ok ? "good" : "bad"))
  .catch(() => setStatus("Backend offline", "bad"));

refreshSession();
`;
  const readme = `# ${title}

${title} is a dependency-free full-stack starter generated by the Lumen agent. It serves the frontend and the JSON API from one Node process, includes a demo login flow, and exposes health and session endpoints for local verification.

## What is included
- Static frontend served by the backend
- JSON endpoints: \`/api/health\`, \`/api/login\`, \`/api/me\`, and \`/api/logout\`
- Cookie-backed in-memory session auth for local demos
- Responsive dark dashboard with guest and authenticated states

## Run locally
\`\`\`bash
npm start
\`\`\`

Open \`http://127.0.0.1:3000\`.

## Demo credentials
- Username: \`demo\`
- Password: \`demo123\`

## Deploy notes
- Upload the full folder to any Node-capable host
- Set \`PORT\` if your platform requires a custom listener
- Start the app with \`npm start\`
`;

  return [
    { type: "write_file", path: "package.json", content: packageJson, reason: "Create hostable package metadata" },
    { type: "write_file", path: "server.cjs", content: server, reason: "Create backend server" },
    { type: "write_file", path: "index.html", content: html, reason: "Create frontend shell" },
    { type: "write_file", path: "styles.css", content: css, reason: "Create styling" },
    { type: "write_file", path: "app.js", content: js, reason: "Create frontend behavior" },
    { type: "write_file", path: "README.md", content: readme, reason: "Create run instructions" }
  ];
}

function reasoningTemperature(level: ReasoningLevel) {
  if (level === "low") return 0.05;
  if (level === "medium") return 0.2;
  if (level === "high") return 0.35;
  return 0.5;
}

function reasoningInstruction(level: ReasoningLevel) {
  if (level === "low") return "Use minimal reasoning and provide a direct, concise result.";
  if (level === "medium") return "Use balanced reasoning and keep the response concise.";
  if (level === "high") return "Use deeper reasoning and verify assumptions before concluding.";
  return "Use maximum careful reasoning and provide the most robust solution with checks.";
}

function agentProfileLabel(profile: string) {
  return profile === "nemoclaw" ? "NemoClaw" : "General";
}

function agentProfileInstructions(profile: string) {
  if (profile === "nemoclaw") {
    return [
      "Agent profile: NemoClaw.",
      "Prioritize local-first execution, explicit approvals, visible tool use, and privacy-aware behavior.",
      "Use the helper lane for summaries, action extraction, and light planning only.",
      "Keep file edits and final execution decisions in the main lane.",
      "Prefer small, inspectable steps over broad speculative changes."
    ].join("\n");
  }
  return [
    "Agent profile: General.",
    "Use normal agent behavior with local-first approval gating.",
    "Keep execution visible and minimize unnecessary tool calls."
  ].join("\n");
}

function agentSkillSummary(profile: string) {
  if (profile === "nemoclaw") {
    return "Skills: privacy guardrails, helper summaries, local-only execution, preview verification";
  }
  return "Skills: planning, file ops, terminal execution, preview checks, git";
}

function helperTaskPresetLabel(preset: string) {
  switch (preset) {
    case "terminal_first":
      return "Terminal First";
    case "browser_first":
      return "Browser First";
    case "repo_first":
      return "Repo First";
    case "transcript_first":
      return "Transcript First";
    default:
      return "General";
  }
}

function helperTaskPresetTask(preset: string): HelperTask | null {
  switch (preset) {
    case "terminal_first":
      return "terminal_summary";
    case "browser_first":
      return "selector_candidates";
    case "repo_first":
      return "action_extraction";
    case "transcript_first":
      return "transcript_compress";
    default:
      return null;
  }
}

function maxPlannerActions(level: ReasoningLevel) {
  if (level === "low") return 2;
  if (level === "medium") return 4;
  if (level === "high") return 8;
  return 12;
}

function detectPortFromFailureText(rawFailure: string) {
  const eaddr = rawFailure.match(/(?:eaddrinuse|address already in use)[^\d]*(\d{2,5})/i)?.[1];
  if (eaddr) return Number(eaddr);
  const urlPort = rawFailure.match(/localhost:(\d{2,5})/i)?.[1];
  if (urlPort) return Number(urlPort);
  return 0;
}

function withPortOverride(command: string, port: number) {
  const trimmed = String(command || "").trim();
  if (!trimmed) return "";
  if (/--port\s+\d+/i.test(trimmed)) {
    return trimmed.replace(/--port\s+\d+/i, `--port ${port}`);
  }
  if (/\b(port|--p)\b/i.test(trimmed)) {
    return trimmed;
  }
  return `${trimmed} --port ${port}`;
}

function parseScriptsFromPackageJson(raw: string) {
  try {
    const parsed = JSON.parse(raw) as { scripts?: Record<string, string> };
    if (!parsed?.scripts || typeof parsed.scripts !== "object") return [];
    return Object.entries(parsed.scripts)
      .filter((entry): entry is [string, string] => typeof entry[0] === "string" && typeof entry[1] === "string")
      .map(([name, command]) => ({ name, command }));
  } catch {
    return [];
  }
}

function shouldRunVerify(level: ReasoningLevel, goal: string, pendingChanges: number) {
  const explicitVerify = /\b(test|lint|verify|check|build|compile)\b/i.test(goal);
  const heavierEdit = /\b(refactor|rewrite|migrate|convert)\b/i.test(goal);
  if (level === "low") return false;
  if (level === "medium") return explicitVerify;
  if (level === "high") return explicitVerify || (pendingChanges > 0 && heavierEdit);
  return pendingChanges > 0 || explicitVerify;
}

function parseChangePatch(diffText: string): ParsedDiff | null {
  const patches = parsePatch(diffText || "");
  return patches[0] || null;
}

function buildHunkMeta(diffText: string): HunkMeta[] {
  const patch = parseChangePatch(diffText);
  if (!patch?.hunks?.length) return [];

  return patch.hunks.map((hunk, index) => {
    const added = hunk.lines.filter((line) => line.startsWith("+")).length;
    const removed = hunk.lines.filter((line) => line.startsWith("-")).length;
    const preview = hunk.lines
      .filter((line) => line.startsWith("+") || line.startsWith("-"))
      .slice(0, 5)
      .join("\n");
    return {
      id: String(index),
      header: `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`,
      added,
      removed,
      preview
    };
  });
}

function buildPatchFromHunks(diffText: string, selectedHunkIds: string[]) {
  const patch = parseChangePatch(diffText);
  if (!patch?.hunks?.length) return "";

  const chosen = patch.hunks.filter((_hunk, index) => selectedHunkIds.includes(String(index)));
  if (!chosen.length) return "";

  return formatPatch({
    ...patch,
    hunks: chosen
  });
}

function parseRelativeSpecifiers(source: string) {
  const specifiers = new Set<string>();
  const patterns = [
    /(?:import|export)\s+[^"'`]*?\sfrom\s+["']([^"']+)["']/g,
    /import\s*\(\s*["']([^"']+)["']\s*\)/g,
    /require\(\s*["']([^"']+)["']\s*\)/g
  ];

  for (const pattern of patterns) {
    let match = pattern.exec(source);
    while (match) {
      const specifier = match[1]?.trim();
      if (specifier?.startsWith(".")) {
        specifiers.add(specifier);
      }
      match = pattern.exec(source);
    }
  }

  return Array.from(specifiers);
}

function resolveLocalCandidatePaths(targetPath: string, specifier: string) {
  const normalizedBase = normalizePath(targetPath.replace(/[\\/][^\\/]+$/, ""), specifier).replace(/\//g, "\\");
  const candidates = new Set<string>();
  const extensions = ["", ".ts", ".tsx", ".js", ".jsx", ".css", ".json", ".md", "\\index.ts", "\\index.tsx", "\\index.js"];

  for (const extension of extensions) {
    candidates.add(`${normalizedBase}${extension}`);
  }

  return Array.from(candidates);
}

function buildFastSummary(
  goal: string,
  actions: AgentAction[],
  actionResults: Array<{ action: AgentAction; result: { ok: boolean; output?: unknown; error?: string }; skipped?: boolean }>,
  pendingCount: number,
  verifyResult: { ok: boolean; output?: unknown; error?: string } | null,
  extra?: string
) {
  const completed = actionResults.filter((item) => item.result.ok && !item.skipped).length;
  const firstChange = actionResults.find((item) => item.action.path)?.action.path;
  const targetText = firstChange ? ` Target: ${fileLabel(firstChange)}.` : "";
  const verifyText = verifyResult ? ` Verify: ${verifyResult.ok ? "pass" : "fail"}.` : "";
  const extraText = extra ? ` ${extra}` : "";
  return `Ran ${completed}/${actions.length} actions for "${goal}". Pending changes: ${pendingCount}.${targetText}${verifyText}${extraText}`.trim();
}

export function AgentPanel({ refreshTree, openFile }: AgentPanelProps) {
  const workspaceRoot = useAppStore((state) => state.workspaceRoot);
  const settings = useAppStore((state) => state.settings);
  const tabs = useAppStore((state) => state.tabs);
  const activeTabId = useAppStore((state) => state.activeTabId);
  const terminalTabs = useAppStore((state) => state.terminalTabs);
  const terminalVisible = useAppStore((state) => state.terminalVisible);
  const addTerminalTab = useAppStore((state) => state.addTerminalTab);
  const setActiveTerminal = useAppStore((state) => state.setActiveTerminal);
  const toggleTerminal = useAppStore((state) => state.toggleTerminal);
  const setRightPanelTab = useAppStore((state) => state.setRightPanelTab);
  const appendAudit = useAppStore((state) => state.appendAudit);
  const appendTimeline = useAppStore((state) => state.appendTimeline);
  const pendingChanges = useAppStore((state) => state.pendingChanges);
  const setPendingChanges = useAppStore((state) => state.setPendingChanges);
  const clearPendingChanges = useAppStore((state) => state.clearPendingChanges);
  const appliedPatchHistory = useAppStore((state) => state.appliedPatchHistory);
  const pushAppliedPatchSet = useAppStore((state) => state.pushAppliedPatchSet);
  const popAppliedPatchSet = useAppStore((state) => state.popAppliedPatchSet);
  const clearAppliedPatchHistory = useAppStore((state) => state.clearAppliedPatchHistory);
  const agentPhase = useAppStore((state) => state.agentPhase);
  const setAgentPhase = useAppStore((state) => state.setAgentPhase);
  const agentMode = useAppStore((state) => state.agentMode);
  const setAgentMode = useAppStore((state) => state.setAgentMode);
  const taskGraph = useAppStore((state) => state.taskGraph);
  const setTaskGraph = useAppStore((state) => state.setTaskGraph);
  const patchTaskNode = useAppStore((state) => state.patchTaskNode);
  const incrementRecoveryAttempt = useAppStore((state) => state.incrementRecoveryAttempt);
  const resetRecoveryAttempt = useAppStore((state) => state.resetRecoveryAttempt);
  const recoveryAttempt = useAppStore((state) => state.recoveryAttempt);
  const patchSessionMemory = useAppStore((state) => state.patchSessionMemory);

  const [prompt, setPrompt] = useState("");
  const [messages, setMessages] = useState<ChatLine[]>([]);
  const [planLines, setPlanLines] = useState<string[]>([]);
  const [goalObjectives, setGoalObjectives] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [streamStatus, setStreamStatus] = useState("");
  const [approval, setApproval] = useState<ApprovalRequest | null>(null);
  const [chatModel, setChatModel] = useState(settings.model);
  const [reasoningLevel, setReasoningLevel] = useState<ReasoningLevel>("medium");
  const [phaseMessageTick, setPhaseMessageTick] = useState(0);
  const [showPlan, setShowPlan] = useState(false);
  const [allowHeuristicFallback, setAllowHeuristicFallback] = useState(false);
  const [autoApproveActions, setAutoApproveActions] = useState(false);
  const [selectedChangeIds, setSelectedChangeIds] = useState<string[]>([]);
  const [selectedHunksByChange, setSelectedHunksByChange] = useState<Record<string, string[]>>({});
  const [activeChangeId, setActiveChangeId] = useState("");

  const promptInputRef = useRef<HTMLTextAreaElement | null>(null);
  const transcriptRef = useRef<HTMLDivElement | null>(null);
  const resolveApprovalRef = useRef<((approved: boolean) => void) | null>(null);
  const lastLiveHintRef = useRef("");
  const autoApplyTriggeredRef = useRef(false);
  const workspaceRootRef = useRef(workspaceRoot);

  const getWorkspaceRoot = useCallback(() => useAppStore.getState().workspaceRoot || workspaceRootRef.current || "", []);
  const resolveWorkspacePath = useCallback((inputPath?: string) => normalizePath(getWorkspaceRoot(), inputPath), [getWorkspaceRoot]);

  useEffect(() => {
    workspaceRootRef.current = workspaceRoot;
  }, [workspaceRoot]);

  useEffect(() => {
    setChatModel((current) => current || settings.model);
  }, [settings.model]);

  useEffect(() => {
    if (!transcriptRef.current) return;
    transcriptRef.current.scrollTop = transcriptRef.current.scrollHeight;
  }, [messages, planLines, pendingChanges, approval, streamStatus, busy, error]);

  useEffect(() => {
    void window.lumen.agent.getTaskGraph().then((state) => {
      setAgentMode(state.mode);
      if (Array.isArray(state.taskGraph)) {
        setTaskGraph(state.taskGraph as Parameters<typeof setTaskGraph>[0]);
      }
    });
  }, [setAgentMode, setTaskGraph]);

  useEffect(() => {
    void window.lumen.agent.setMode({ mode: agentMode, taskGraph });
  }, [agentMode, taskGraph]);

  useEffect(() => {
    if (!pendingChanges.length) {
      setSelectedChangeIds([]);
      setSelectedHunksByChange({});
      setActiveChangeId("");
      return;
    }

    setSelectedChangeIds((current) => {
      const available = new Set(pendingChanges.map((change) => change.id));
      const filtered = current.filter((id) => available.has(id));
      return filtered.length ? filtered : pendingChanges.map((change) => change.id);
    });
    setSelectedHunksByChange((current) => {
      const next: Record<string, string[]> = {};
      for (const change of pendingChanges) {
        const availableHunks = buildHunkMeta(change.diff).map((hunk) => hunk.id);
        if (!availableHunks.length) {
          next[change.id] = [];
          continue;
        }
        const existing = (current[change.id] || []).filter((id) => availableHunks.includes(id));
        next[change.id] = existing.length ? existing : availableHunks;
      }
      return next;
    });
    setActiveChangeId((current) => (pendingChanges.some((change) => change.id === current) ? current : pendingChanges[0].id));
  }, [pendingChanges]);

  const ensureNamedTerminal = useCallback(
    async (title: string) => {
      const existing = terminalTabs.find((tab) => tab.title === title);
      if (existing) {
        setActiveTerminal(existing.id);
        if (!terminalVisible) toggleTerminal();
        return existing.id;
      }

      const created = await window.lumen.terminal.create({ cols: 120, rows: 30 });
      addTerminalTab({ id: created.id, title });
      setActiveTerminal(created.id);
      if (!terminalVisible) toggleTerminal();
      return created.id;
    },
    [addTerminalTab, setActiveTerminal, terminalTabs, terminalVisible, toggleTerminal]
  );

  const recordAudit = useCallback(
    (entry: Parameters<typeof appendAudit>[0]) => {
      appendAudit(entry);
      const timelineEntry = timelineFromAudit(entry);
      if (timelineEntry) {
        appendTimeline(timelineEntry);
      }
    },
    [appendAudit, appendTimeline]
  );

  useEffect(() => {
    if (agentMode !== "live_build") return;
    const runLiveBuildTick = () =>
      void (async () => {
        if (liveBuildCommandInFlightRef.current) return;
        recordAudit({
          id: makeId(),
          timestamp: new Date().toISOString(),
          action: "agent.live_build_tick",
          detail: {
            profile: settings.agentProfile,
            preset: settings.permissionPreset,
            busy,
            terminalCount: terminalTabs.length
          }
        });

        if (busy) return;

        const liveTerminalId = await ensureNamedTerminal("Live Build");
        const status = await window.lumen.preview.status().catch(() => null);
        if (status) {
          patchSessionMemory({
            activePreviewUrl: status.url || "",
            previewMode: status.mode
          });
          const hint = status.browser.consoleErrors
            ? `Preview has ${status.browser.consoleErrors} console error(s).`
            : status.browser.networkErrors
              ? `Preview has ${status.browser.networkErrors} network error(s).`
              : status.running
                ? "Preview is running cleanly."
                : "No preview currently running.";
          if (hint !== lastLiveHintRef.current) {
            lastLiveHintRef.current = hint;
            pushMessage("system", `Live Build: ${hint}`);
          }
        }

        if (settings.permissionPreset !== "read_only") {
          recordAudit({
            id: makeId(),
            timestamp: new Date().toISOString(),
            action: "agent.run_cmd",
            detail: {
              command: "git status --short",
              terminalId: liveTerminalId,
              preset: settings.permissionPreset,
              profile: settings.agentProfile,
              mode: "live_build",
              phase: "attempt"
            }
          });
          recordAudit({
            id: makeId(),
            timestamp: new Date().toISOString(),
            action: "agent.live_build_run_cmd",
            detail: {
              command: "git status --short",
              terminalId: liveTerminalId,
              preset: settings.permissionPreset,
              profile: settings.agentProfile
            }
          });
          liveBuildCommandInFlightRef.current = true;
          try {
            const result = await window.lumen.agent.runCmd({
              command: "git status --short",
              terminalId: liveTerminalId,
              approved: true,
              source: "agent",
              preset: settings.permissionPreset
            });
            recordAudit({
              id: makeId(),
              timestamp: new Date().toISOString(),
              action: "agent.live_build_run_cmd_result",
              detail: {
                command: "git status --short",
                terminalId: liveTerminalId,
                code: result.code,
                preset: settings.permissionPreset,
                profile: settings.agentProfile
              }
            });
          } catch (error) {
            recordAudit({
              id: makeId(),
              timestamp: new Date().toISOString(),
              action: "agent.live_build_run_cmd_error",
              detail: {
                command: "git status --short",
                terminalId: liveTerminalId,
                preset: settings.permissionPreset,
                profile: settings.agentProfile,
                error: String(error instanceof Error ? error.message : error)
              }
            });
          } finally {
            liveBuildCommandInFlightRef.current = false;
          }
        }
      })();

    runLiveBuildTick();
    const timer = setInterval(runLiveBuildTick, liveBuildLoopIntervalMs(settings.lowResourceMode));
    return () => clearInterval(timer);
  }, [agentMode, busy, ensureNamedTerminal, patchSessionMemory, recordAudit, settings.agentProfile, settings.lowResourceMode, settings.permissionPreset, terminalTabs]);

  const activeTabPath = useMemo(() => tabs.find((tab) => tab.id === activeTabId)?.path || "", [tabs, activeTabId]);
  const helperConnection = useMemo(
    () =>
      settings.helperEnabled && !settings.lowResourceMode
        ? {
            baseUrl: (settings.helperUsesMainConnection ? settings.baseUrl : settings.helperBaseUrl).trim(),
            model: settings.helperModel.trim(),
            apiKey: settings.helperUsesMainConnection ? settings.apiKey : settings.helperApiKey
          }
        : null,
    [
      settings.apiKey,
      settings.baseUrl,
      settings.helperApiKey,
      settings.helperBaseUrl,
      settings.helperEnabled,
      settings.helperModel,
      settings.helperUsesMainConnection,
      settings.lowResourceMode
    ]
  );
  const canAutoApprove = settings.permissionPreset === "full_local_workspace" || settings.permissionPreset === "trusted_workspace_profile";
  const phaseMessage = useMemo(() => getPhaseMessage(agentPhase, phaseMessageTick), [agentPhase, phaseMessageTick]);
  const showPhaseMessage = busy || Boolean(streamStatus) || Boolean(approval) || agentMode === "live_build";

  const pushMessage = (role: ChatLine["role"], text: string, meta?: ChatLine["meta"]) => {
    setMessages((prev) => [...prev, { id: makeId(), role, text, meta }]);
  };

  const shouldMirrorLoopAudit = (action: string) =>
    ![
      "agent.run_cmd",
      "agent.preview_start",
      "agent.preview_status",
      "agent.preview_snapshot",
      "agent.preview_screenshot",
      "agent.preview_click",
      "agent.preview_type",
      "agent.preview_press",
      "agent.git_status",
      "agent.git_diff",
      "agent.git_stage",
      "agent.git_unstage",
      "agent.git_commit",
      "agent.git_push"
    ].includes(action);

  const evaluatePolicyForAction = async (action: AgentAction) => {
    return await window.lumen.policy.evaluate({
      actionType: action.type,
      command: action.command || "",
      preset: settings.permissionPreset
    });
  };

  useEffect(() => {
    if (!showPhaseMessage) return;
    const timer = setInterval(() => {
      setPhaseMessageTick((current) => current + 1);
    }, 2800);
    return () => clearInterval(timer);
  }, [showPhaseMessage]);

  const toggleChangeSelection = (changeId: string) => {
    setSelectedChangeIds((current) =>
      current.includes(changeId) ? current.filter((id) => id !== changeId) : [...current, changeId]
    );
  };

  const toggleHunkSelection = (changeId: string, hunkId: string) => {
    setSelectedHunksByChange((current) => {
      const existing = current[changeId] || [];
      const next = existing.includes(hunkId) ? existing.filter((id) => id !== hunkId) : [...existing, hunkId];
      return { ...current, [changeId]: next };
    });
  };

  const setAllHunksSelected = (changeId: string, selected: boolean) => {
    const change = pendingChanges.find((item) => item.id === changeId);
    if (!change) return;
    const allHunks = buildHunkMeta(change.diff).map((hunk) => hunk.id);
    setSelectedHunksByChange((current) => ({ ...current, [changeId]: selected ? allHunks : [] }));
  };

  const liveBuildCommandInFlightRef = useRef(false);

  const requestApproval = async (action: AgentAction, requirement: PermissionRequirement) => {
    const decision = await evaluatePolicyForAction(action);
    recordAudit({
      id: makeId(),
      timestamp: new Date().toISOString(),
      action: "policy.evaluate",
      detail: {
        actionType: action.type,
        allowed: decision.allowed,
        requiresApproval: decision.requiresApproval,
        risk: decision.risk,
        preset: decision.preset,
        reason: decision.reason,
        mode: agentMode
      }
    });
    if (!decision.allowed) {
      throw new Error(decision.reason);
    }
    if (!decision.requiresApproval) return true;
    const canAutoApprove = settings.permissionPreset === "full_local_workspace" || settings.permissionPreset === "trusted_workspace_profile";
    if (autoApproveActions && canAutoApprove) {
      pushMessage("system", `Auto-approved: ${action.type}${action.path ? ` (${fileLabel(action.path)})` : ""}`);
      recordAudit({
        id: makeId(),
        timestamp: new Date().toISOString(),
        action: "policy.auto_approve",
        detail: {
          actionType: action.type,
          preset: settings.permissionPreset,
          reason: decision.reason,
          mode: agentMode
        }
      });
      return true;
    }
    setRightPanelTab("agent");
    pushMessage(
      "system",
      `Approval needed: ${action.type}${action.path ? ` (${fileLabel(action.path)})` : action.command ? ` (${action.command})` : ""}.`
    );
    appendTimeline(
      createTimelineEntry({
        phase: "execute",
        status: "blocked",
        title: "Waiting for approval",
        detail: `${action.type} · ${requirement.reason}`,
        source: "agent"
      })
    );
    return await new Promise<boolean>((resolve) => {
      resolveApprovalRef.current = resolve;
      setApproval({
        action,
        requirement: {
          ...requirement,
          reason: `${requirement.reason} · ${decision.reason}`
        }
      });
    });
  };

  const approveCurrentApproval = () => {
    resolveApprovalRef.current?.(true);
    resolveApprovalRef.current = null;
    setApproval(null);
  };

  const denyCurrentApproval = () => {
    resolveApprovalRef.current?.(false);
    resolveApprovalRef.current = null;
    setApproval(null);
  };

  const streamToText = async (
    modelMessages: Array<{ role: "system" | "user" | "assistant"; content: string }>,
    options?: {
      includeReasoning?: boolean;
      statusLabel?: string;
      modelRole?: "main" | "helper";
      helperTask?: HelperTask;
    }
  ) => {
    const requestId = makeId();
    const requestedRole = options?.modelRole || "main";
    const presetTask = helperTaskPresetTask(settings.helperTaskPreset);
    const requestedHelperTask = options?.helperTask || presetTask;
    if (requestedRole === "helper" && !requestedHelperTask) {
      throw new Error("Helper lane requires a helper task preset or explicit helper task.");
    }
    if (requestedHelperTask && !HELPER_TASKS.includes(requestedHelperTask)) {
      throw new Error(`Unsupported helper task: ${requestedHelperTask}`);
    }
    if (options?.helperTask && !HELPER_TASKS.includes(options.helperTask)) {
      throw new Error(`Unsupported helper task: ${options.helperTask}`);
    }

    const canUseHelper = requestedRole === "helper" && helperConnection?.baseUrl && helperConnection?.model && !settings.lowResourceMode;
    const modelRole = canUseHelper ? "helper" : "main";
    const modelConfig = canUseHelper
      ? helperConnection
      : {
          baseUrl: settings.baseUrl,
          model: chatModel.trim() || settings.model,
          apiKey: settings.apiKey
        };
    const chosenModel = modelConfig.model;
    const includeReasoning = options?.includeReasoning !== false;
    const skillQuery = modelMessages
      .filter((message) => message.role === "user")
      .map((message) => message.content)
      .join("\n\n")
      .trim();
    const skillContext = skillQuery
      ? await window.lumen.skills
          .recommend({
            query: skillQuery,
            limit: settings.lowResourceMode ? 1 : requestedRole === "helper" ? 1 : 3,
            includeContent: true,
            maxContentChars: settings.lowResourceMode ? 2400 : 6000
          })
          .then((result) => result.prompt)
          .catch(() => "")
      : "";
    const helperTaskSummary = requestedRole === "helper" ? `Helper task preset: ${helperTaskPresetLabel(settings.helperTaskPreset)}` : "";
    const enhancedMessages = includeReasoning
      ? [
          { role: "system" as const, content: `Reasoning mode: ${reasoningInstruction(reasoningLevel)}` },
          { role: "system" as const, content: agentProfileInstructions(settings.agentProfile) },
          ...(skillContext ? [{ role: "system" as const, content: skillContext }] : []),
          ...(helperTaskSummary ? [{ role: "system" as const, content: helperTaskSummary }] : []),
          ...modelMessages
        ]
      : modelMessages;

    return await new Promise<string>((resolve, reject) => {
      let full = "";
      const hasStreamTimeouts = false;
      const firstTokenTimeoutMs = modelRole === "helper" ? 20000 : 300000;
      const inactivityTimeoutMs = modelRole === "helper" ? 20000 : settings.lowResourceMode ? 180000 : 300000;
      let timeout: ReturnType<typeof setTimeout> | null = null;
      const clearStreamTimeout = () => {
        if (!timeout) return;
        clearTimeout(timeout);
        timeout = null;
      };
      const scheduleTimeout = (ms: number, message: string) => {
        clearStreamTimeout();
        timeout = setTimeout(() => {
          offChunk();
          offStatus();
          offDone();
          offError();
          setStreamStatus("");
          reject(new Error(message));
        }, ms);
      };
      if (hasStreamTimeouts) {
        scheduleTimeout(firstTokenTimeoutMs, `${modelRole === "helper" ? "Helper" : "Main"} model timeout after ${firstTokenTimeoutMs}ms`);
      }
      const touchTimeout = () => {
        if (!hasStreamTimeouts) return;
        scheduleTimeout(
          inactivityTimeoutMs,
          `${modelRole === "helper" ? "Helper" : "Main"} model stream stalled after ${inactivityTimeoutMs}ms without activity`
        );
      };
      setStreamStatus(options?.statusLabel || `Contacting ${modelRole === "helper" ? "helper" : "main"} model: ${chosenModel}`);

      const offChunk = window.lumen.llm.onChunk(({ requestId: chunkId, delta }) => {
        if (chunkId !== requestId) return;
        touchTimeout();
        full += delta;
      });
      const offStatus = window.lumen.llm.onStatus(({ requestId: statusId, message }) => {
        if (statusId !== requestId) return;
        touchTimeout();
        setStreamStatus(message || "Streaming response...");
      });
      const offDone = window.lumen.llm.onDone(({ requestId: doneId }) => {
        if (doneId !== requestId) return;
        offChunk();
        offStatus();
        offDone();
        offError();
        clearStreamTimeout();
        setStreamStatus("");
        resolve(full);
      });
      const offError = window.lumen.llm.onError(({ requestId: errorId, error: streamError }) => {
        if (errorId !== requestId) return;
        offChunk();
        offStatus();
        offDone();
        offError();
        clearStreamTimeout();
        setStreamStatus("");
        reject(new Error(streamError));
      });

      void window.lumen.llm
        .startStream({
          requestId,
          config: {
            baseUrl: modelConfig.baseUrl,
            model: chosenModel,
            apiKey: modelConfig.apiKey,
            temperature: reasoningTemperature(reasoningLevel)
          },
          messages: enhancedMessages
        })
        .catch((nextError) => {
          offChunk();
          offStatus();
          offDone();
          offError();
          clearStreamTimeout();
          setStreamStatus("");
          reject(nextError instanceof Error ? nextError : new Error("Failed to start stream"));
        });
    });
  };

  const ensureMainModelConnected = async () => {
    const baseUrl = String(settings.baseUrl || "").trim();
    const requestedModel = String(chatModel.trim() || settings.model || "").trim();
    if (!baseUrl) {
      throw new Error("Main model base URL is empty. Open Settings and configure Local LLM endpoint.");
    }
    if (!requestedModel) {
      throw new Error("Main model name is empty. Open Settings and select a model.");
    }
    const tested = await window.lumen.llm.test({
      baseUrl,
      model: requestedModel,
      apiKey: settings.apiKey
    });
    const modelUsed = String(tested.modelUsed || requestedModel).trim();
    if (modelUsed && modelUsed !== chatModel) {
      setChatModel(modelUsed);
    }
    return {
      modelUsed,
      note: String(tested.note || "").trim()
    };
  };

  const resolveTargetPath = (goal: string) => {
    const fromPrompt = extractPathFromPrompt(goal);
    if (fromPrompt) return resolveWorkspacePath(fromPrompt);
    if (activeTabPath) return activeTabPath;
    return "";
  };

  const gatherRelatedContext = async (targetPath: string, source: string) => {
    const candidatePaths = new Set<string>();
    for (const specifier of parseRelativeSpecifiers(source)) {
      for (const candidate of resolveLocalCandidatePaths(targetPath, specifier)) {
        candidatePaths.add(candidate);
      }
    }

    const siblingBase = targetPath.replace(/\.[^.]+$/, "");
    [`${siblingBase}.css`, `${siblingBase}.module.css`, `${siblingBase}.json`].forEach((candidate) => candidatePaths.add(candidate));

    const related: RelatedFileContext[] = [];
    for (const candidate of Array.from(candidatePaths)) {
      if (candidate === targetPath || related.length >= 3) continue;
      try {
        const file = await window.lumen.workspace.read({ path: candidate });
        if (!file.content.trim()) continue;
        related.push({
          path: file.path,
          content: file.content.slice(0, 12000)
        });
      } catch {
        // Ignore missing or unreadable neighbor files.
      }
    }

    return related;
  };

  const shouldUseDirectEditPath = (goal: string) => {
    if (isBuildIntent(goal) || !isEditIntent(goal)) return false;
    return Boolean(resolveTargetPath(goal));
  };

  const heuristicActions = (goal: string): AgentAction[] => {
    const actions: AgentAction[] = [];
    const targetPath = resolveTargetPath(goal);

    if (isBuildIntent(goal)) {
      return defaultScaffoldActions(goal);
    }

    if (isPreviewIntent(goal)) {
      return [
        { type: "preview_start", path: ".", reason: "Run the current project preview inside the workspace" },
        { type: "preview_snapshot", reason: "Inspect the running preview" }
      ];
    }

    if (isReadIntent(goal) && targetPath) {
      actions.push({ type: "read_file", path: targetPath, reason: "Read target file from prompt/active tab" });
    }

    if (isEditIntent(goal) && targetPath) {
      actions.push({ type: "read_file", path: targetPath, reason: "Load file before edit proposal" });
    }

    if (actions.length > 0) return actions;
    return fallbackActions(goal);
  };

  const enrichPlannedActions = (goal: string, actions: AgentAction[]): AgentAction[] => {
    const targetPath = resolveTargetPath(goal);
    const next = [...actions];
    const hasScopeAction = next.some((action) => action.type === "list_dir" || action.type === "read_file" || action.type === "search_files");
    const hasWriteAction = next.some((action) => action.type === "write_file" || action.type === "delete_file");

    if (isEditIntent(goal) && targetPath && !next.some((action) => action.type === "read_file" && resolveWorkspacePath(action.path) === targetPath)) {
      next.unshift({
        type: "read_file",
        path: targetPath,
        reason: "Planner enrichment: load target file before edits"
      });
    }

    if (hasWriteAction && !hasScopeAction) {
      next.unshift({
        type: "list_dir",
        path: ".",
        reason: "Planner enrichment: refresh workspace structure before writes"
      });
    }

    if (
      hasWriteAction &&
      !next.some((action) => action.type === "read_file" && String(action.path || "").toLowerCase().endsWith("package.json"))
    ) {
      next.push({
        type: "read_file",
        path: "package.json",
        reason: "Planner enrichment: inspect scripts/dependencies before verify"
      });
    }

    const deduped: AgentAction[] = [];
    const seen = new Set<string>();
    for (const action of next) {
      const key = [
        action.type,
        action.path || "",
        action.command || "",
        action.query || "",
        action.selector || "",
        action.text || "",
        action.key || ""
      ].join("::");
      if (seen.has(key)) continue;
      seen.add(key);
      deduped.push(action);
    }

    const hardLimit = Math.max(6, maxPlannerActions(reasoningLevel) + 3);
    return deduped.slice(0, hardLimit);
  };

  const buildScaffoldActions = async (goal: string): Promise<AgentAction[]> => {
    const fallback = isFullStackBuildGoal(goal) ? fullStackScaffoldActions(goal) : defaultScaffoldActions(goal);
    if (isFullStackBuildGoal(goal)) {
      return fallback;
    }
    const prompt = [
      "Return only a JSON array.",
      "Schema:",
      '[{"path":"relative/path.ext","content":"full file content"}]',
      "Return raw file contents only in each content field. Do not wrap file content in summary/content envelopes.",
      "Generate a complete starter app that is runnable offline.",
      "Keep to 3-8 files.",
      "No markdown fences.",
      "No prose outside JSON."
    ].join("\n");

    try {
      const text = await streamToText([
        { role: "system", content: prompt },
        { role: "user", content: `Build this app or website:\n${goal}` }
      ]);
      const cleaned = extractJsonArrayText(text);
      const parsed = JSON.parse(cleaned);
      if (!Array.isArray(parsed)) {
        if (!allowHeuristicFallback) {
          throw new Error("Scaffold planner returned invalid JSON format.");
        }
        return fallback;
      }

      const generated = parsed
        .filter((item): item is { path: string; content: string } => {
          if (!item || typeof item !== "object") return false;
          const candidate = item as Record<string, unknown>;
          return typeof candidate.path === "string" && typeof candidate.content === "string";
        })
        .map((item) => {
          const targetPath = item.path.replace(/\\/g, "/").replace(/^\/+/, "");
          return {
            type: "write_file" as const,
            path: targetPath,
            content: repairGeneratedContent(goal, targetPath, item.content),
            reason: "Scaffold project file"
          };
        })
        .filter((item) => item.path.length > 0 && !item.path.includes(".."))
        .filter((item) => item.content.length > 0);

      if (!generated.length) {
        if (!allowHeuristicFallback) {
          throw new Error("Scaffold planner returned no file outputs.");
        }
        return fallback;
      }
      return generated;
    } catch (nextError) {
      if (!allowHeuristicFallback) {
        const message = nextError instanceof Error ? nextError.message : "Unknown scaffold planner error";
        throw new Error(`Scaffold generation failed: ${message}`);
      }
      return fallback;
    }
  };

  const proposeDirectEdit = async (goal: string): Promise<DirectEditResult | null> => {
    const targetPath = resolveTargetPath(goal);
    if (!targetPath || !isEditIntent(goal)) return null;

    const targetLabel = fileLabel(targetPath).toLowerCase();
    const fullStackLabels = new Set(["package.json", "server.cjs", "index.html", "styles.css", "app.js", "readme.md"]);
    if (isFullStackBuildGoal(goal) && fullStackLabels.has(targetLabel)) {
      const nextContent =
        targetLabel === "package.json"
          ? fallbackPackageJson(goal)
          : fullStackFallbackContent(goal, targetPath);
      if (nextContent) {
        let before = "";
        let existedBefore = true;
        try {
          before = (await window.lumen.workspace.read({ path: targetPath })).content;
        } catch {
          before = "";
          existedBefore = false;
        }
        if (before === nextContent) return null;
        return {
          pendingChange: {
            id: makeId(),
            type: "write" as const,
            path: targetPath,
            previousContent: before,
            nextContent,
            existedBefore,
            diff: buildDiff(targetPath, before, nextContent)
          },
          summary: `Prepared ${fileLabel(targetPath)} from full-stack fallback scaffold.`,
          relatedPaths: []
        };
      }
    }

    let before = "";
    let existedBefore = true;
    try {
      before = (await window.lumen.workspace.read({ path: targetPath })).content;
    } catch {
      before = "";
      existedBefore = false;
    }

    if (before.length > 180000) {
      throw new Error("Active file is too large for direct edit fallback. Open a smaller file or specify targeted edits.");
    }

    const relatedContext = before ? await gatherRelatedContext(targetPath, before) : [];

    const systemPrompt = [
      "You are Lumen IDE fast edit mode.",
      agentProfileInstructions(settings.agentProfile),
      reasoningInstruction(reasoningLevel),
      "Return only JSON with keys summary and content.",
      'Schema: {"summary":"short user-facing summary","content":"full updated file content"}',
      "Make the smallest correct edit that satisfies the request.",
      "Preserve unrelated code, imports, formatting style, and working behavior.",
      "Do not include markdown fences or extra prose.",
      "Return raw file contents in the content field, not summary/content envelopes."
    ].join("\n");

    const text = await streamToText([
      { role: "system", content: systemPrompt },
      {
        role: "user",
        content: [
          `User request:\n${goal}`,
          `Target file:\n${targetPath}`,
          before ? `Current file content:\n${before}` : "Current file content:\n<file does not exist yet>",
          relatedContext.length
            ? `Related workspace context:\n${relatedContext
                .map((item) => `FILE: ${item.path}\n${item.content}`)
                .join("\n\n")}`
            : ""
        ]
          .filter(Boolean)
          .join("\n\n")
      }
    ], { statusLabel: `Editing ${fileLabel(targetPath)}...` });

    const cleaned = extractJsonObjectText(text);
    let nextContent = "";
    let summary = "";

    try {
      const parsed = JSON.parse(cleaned) as { summary?: string; content?: string };
      nextContent = repairGeneratedContent(goal, targetPath, String(parsed.content || "")).trimEnd();
      summary = String(parsed.summary || "").trim();
    } catch {
      nextContent = repairGeneratedContent(goal, targetPath, cleaned).trimEnd();
    }

    if (!nextContent || nextContent === before) return null;

    return {
      pendingChange: {
        id: makeId(),
        type: "write" as const,
        path: targetPath,
        previousContent: before,
        nextContent,
        existedBefore,
        diff: buildDiff(targetPath, before, nextContent)
      },
      summary: summary || `Prepared edits for ${fileLabel(targetPath)}.`,
      relatedPaths: relatedContext.map((item) => item.path)
    };
  };

  const collectPlannerContext = async (goal: string) => {
    const keywords = extractGoalKeywords(goal);
    const keywordQueries = keywords.slice(0, settings.lowResourceMode ? 1 : 3);
    const keywordSearches = await Promise.all(
      keywordQueries.map((query) =>
        window.lumen.workspace
          .search({ query, maxResults: settings.lowResourceMode ? 5 : 10 })
          .then((result) => ({ query, results: result.results }))
          .catch(() => ({ query, results: [] as Array<{ path: string; line: number; preview: string }> }))
      )
    );
    const plannerCandidates = Array.from(
      new Set(
        keywordSearches
          .flatMap((entry) => entry.results)
          .slice(0, settings.lowResourceMode ? 8 : 20)
          .map((entry) => entry.path)
      )
    );

    const [inspection, gitStatus, previewStatus, directory] = await Promise.all([
      window.lumen.workspace.inspect({ path: "." }).catch(() => null),
      window.lumen.git.status().catch(() => null),
      window.lumen.preview.status().catch(() => null),
      window.lumen.workspace.list({ path: "." }).catch(() => null)
    ]);

    const topEntries = (directory?.tree?.children || [])
      .slice(0, settings.lowResourceMode ? 10 : 20)
      .map((entry) => `${entry.type === "dir" ? "dir" : "file"}:${entry.name}`);

    const candidatePaths = Array.from(
      new Set(
        [
          activeTabPath,
          ...(gitStatus?.files || []).map((file: { path: string }) => file.path),
          ...plannerCandidates
        ]
          .filter(Boolean)
          .slice(0, settings.lowResourceMode ? 6 : 14)
      )
    );
    const contextFiles = (
      await Promise.all(
        candidatePaths.map(async (candidate) => {
          try {
            const file = await window.lumen.workspace.read({ path: resolveWorkspacePath(candidate) });
            const snippet = file.content.slice(0, settings.lowResourceMode ? 1200 : 2400);
            return {
              path: file.path,
              snippet
            };
          } catch {
            return null;
          }
        })
      )
    ).filter((item): item is { path: string; snippet: string } => Boolean(item));

    const memory = useAppStore.getState().sessionMemory;
    const currentWorkspaceRoot = getWorkspaceRoot();
    return {
      goal,
      workspaceRoot: currentWorkspaceRoot,
      activeTabPath,
      lowResourceMode: settings.lowResourceMode,
      onlineMode: settings.onlineMode,
      trustPreset: settings.permissionPreset,
      inspection: inspection
        ? {
            framework: inspection.framework,
            runCommand: inspection.runCommand,
            buildCommand: inspection.buildCommand,
            scripts: inspection.scripts.map((script) => script.name),
            devUrl: inspection.devUrl
          }
        : null,
      git: gitStatus
        ? {
            branch: gitStatus.branch,
            changedFiles: gitStatus.files.slice(0, 20).map((file) => file.path)
          }
        : null,
      preview: previewStatus
        ? {
            running: previewStatus.running,
            mode: previewStatus.mode,
            url: previewStatus.url,
            consoleErrors: previewStatus.browser.consoleErrors,
            networkErrors: previewStatus.browser.networkErrors
          }
        : null,
      memory: {
        currentGoal: memory.currentGoal,
        lastFailedCommand: memory.lastFailedCommand,
        knownBlockers: memory.knownBlockers.slice(0, 6),
        filesTouched: memory.filesTouched.slice(0, 12)
      },
      topEntries,
      keywords,
      plannerCandidates,
      contextFiles
    };
  };

  const deriveObjectivesFromActions = (goal: string, actions: AgentAction[]) => {
    const base = actions.slice(0, 8).map((action) => {
      if (action.type === "run_cmd" && action.command) return `Run: ${action.command}`;
      if (action.path) return `${action.type} ${fileLabel(action.path)}`;
      if (action.query) return `${action.type} "${action.query}"`;
      return action.type;
    });
    if (base.length) return base;
    return [`Scope workspace for: ${goal}`];
  };

  const draftObjectivesWithHelper = async (goal: string, context: unknown, actions: AgentAction[]) => {
    if (!helperConnection?.model || settings.lowResourceMode) {
      return deriveObjectivesFromActions(goal, actions);
    }
    try {
      const text = await streamToText(
        [
          {
            role: "system",
            content: [
              "You are Lumen objective planner.",
              "Return only JSON array with 3-8 concise objective lines.",
              "Each line should be directly actionable and ordered by dependency."
            ].join("\n")
          },
          {
            role: "user",
            content: JSON.stringify({ goal, context, actions }, null, 2)
          }
        ],
        {
          includeReasoning: false,
          modelRole: "helper",
          helperTask: "mini_plan",
          statusLabel: `Helper objectives: ${helperConnection.model}`
        }
      );
      const parsed = JSON.parse(text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, ""));
      if (!Array.isArray(parsed)) return deriveObjectivesFromActions(goal, actions);
      const items = parsed.map((line) => String(line || "").trim()).filter(Boolean).slice(0, 8);
      return items.length ? items : deriveObjectivesFromActions(goal, actions);
    } catch {
      return deriveObjectivesFromActions(goal, actions);
    }
  };

  const draftMiniPlanWithHelper = async (goal: string, context: unknown) => {
    if (!helperConnection?.model || settings.lowResourceMode) return [];
    try {
      const text = await streamToText(
        [
          {
            role: "system",
            content: [
              "You are Lumen helper planner.",
              "Return only a JSON array of 3-8 short plan lines.",
              'Example: ["Scope files", "Run preview", "Propose diff"]'
            ].join("\n")
          },
          {
            role: "user",
            content: JSON.stringify({ goal, context }, null, 2)
          }
        ],
        {
          includeReasoning: false,
          modelRole: "helper",
          helperTask: "mini_plan",
          statusLabel: `Helper mini-plan: ${helperConnection.model}`
        }
      );
      const parsed = JSON.parse(text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, ""));
      if (!Array.isArray(parsed)) return [];
      return parsed.map((line) => String(line || "").trim()).filter(Boolean).slice(0, 8);
    } catch {
      return [];
    }
  };

  const planActions = async (goal: string, context: unknown): Promise<AgentAction[]> => {
    const systemPrompt = [
      "You are Lumen IDE autonomous planner.",
      agentProfileInstructions(settings.agentProfile),
      "Return only JSON array. No prose.",
      `Reasoning level: ${reasoningLevel}`,
      reasoningInstruction(reasoningLevel),
      `Prefer no more than ${maxPlannerActions(reasoningLevel)} actions unless strictly needed.`,
      "Break the goal into concrete subtasks and include only executable tool actions.",
      "Allowed action types:",
      "list_dir, read_file, search_files, write_file, delete_file, run_cmd, preview_start, preview_status, preview_snapshot, preview_screenshot, preview_click, preview_type, preview_press, git_status, git_diff, git_stage, git_unstage, git_commit, git_push",
      "For write_file include path and full desired content.",
      "Use preview_start to run the current project or a static workspace folder in Lumen preview.",
      "Use preview_snapshot after preview_start to inspect the page text/title.",
      "Use preview_screenshot when visual evidence is useful.",
      "Use preview_click and preview_type with CSS selectors.",
      "Avoid risky git actions unless user clearly asks for git commit/push.",
      "Do not use remote actions."
    ].join("\n");

    try {
      const text = await streamToText([
        { role: "system", content: systemPrompt },
        {
          role: "user",
          content: [
            `Goal:\n${goal}`,
            "Workspace context:",
            JSON.stringify(context, null, 2)
          ].join("\n\n")
        }
      ], {
        statusLabel: helperConnection?.model ? `Planning with helper model: ${helperConnection.model}` : "Planning actions...",
        modelRole: "helper",
        helperTask: "action_extraction"
      });
      const actions = extractActionsFromText(text).slice(0, maxPlannerActions(reasoningLevel));
      if (actions.length === 0) {
        if (!allowHeuristicFallback) {
          throw new Error("Planner model returned no executable actions.");
        }
        return heuristicActions(goal);
      }
      if (isBuildIntent(goal) && !hasBuildOutputActions(actions)) {
        return await buildScaffoldActions(goal);
      }
      return enrichPlannedActions(goal, actions);
    } catch (nextError) {
      if (!allowHeuristicFallback) {
        const message = nextError instanceof Error ? nextError.message : "Unknown planner model error";
        throw new Error(`Planner stopped: ${message}`);
      }
      const fallback = heuristicActions(goal);
      if (isBuildIntent(goal) && !hasBuildOutputActions(fallback)) {
        return await buildScaffoldActions(goal);
      }
      return enrichPlannedActions(goal, fallback);
    }
  };

  const executeAction = async (action: AgentAction, goalContext = useAppStore.getState().sessionMemory.currentGoal || "") => {
    const policyDecision = await evaluatePolicyForAction(action);
    if (!policyDecision.allowed) {
      return { ok: false, error: policyDecision.reason };
    }
    switch (action.type) {
      case "list_dir": {
        const listed = await window.lumen.workspace.list({ path: resolveWorkspacePath(action.path) });
        return { ok: true, output: listed.tree };
      }
      case "read_file": {
        const read = await window.lumen.workspace.read({ path: resolveWorkspacePath(action.path) });
        return { ok: true, output: read.content };
      }
      case "search_files": {
        const result = await window.lumen.workspace.search({ query: action.query || "", maxResults: 80 });
        return { ok: true, output: result.results };
      }
      case "write_file": {
        const targetPath = resolveWorkspacePath(action.path);
        let before = "";
        let existedBefore = true;
        try {
          before = (await window.lumen.workspace.read({ path: targetPath })).content;
        } catch {
          before = "";
          existedBefore = false;
        }
        const next = repairGeneratedContent(goalContext, targetPath, String(action.content || ""));
        const diff = buildDiff(targetPath, before, next);

        return {
          ok: true,
          output: "pending write",
          pendingChange: {
            id: makeId(),
            type: "write" as const,
            path: targetPath,
            previousContent: before,
            nextContent: next,
            existedBefore,
            diff
          }
        };
      }
      case "delete_file": {
        const targetPath = resolveWorkspacePath(action.path);
        const before = (await window.lumen.workspace.read({ path: targetPath })).content;
        const diff = buildDiff(targetPath, before, "");
        return {
          ok: true,
          output: "pending delete",
          pendingChange: {
            id: makeId(),
            type: "delete" as const,
            path: targetPath,
            previousContent: before,
            nextContent: "",
            existedBefore: true,
            diff
          }
        };
      }
      case "run_cmd": {
        const terminalId = await ensureNamedTerminal("Agent");
        const result = await window.lumen.agent.runCmd({
          command: action.command || "",
          terminalId,
          approved: true,
          source: "agent",
          preset: settings.permissionPreset
        });
        if (result.code !== 0) {
          patchSessionMemory({
            lastFailedCommand: action.command || "",
            knownBlockers: [result.stderr || result.stdout || "Command failed"]
          });
        }
        return { ok: result.code === 0, output: `${result.stdout}\n${result.stderr}`.trim() };
      }
      case "preview_start": {
        setRightPanelTab("preview");
        const terminalId = await ensureNamedTerminal("Preview");
        try {
          const result = await window.lumen.preview.startProject({
            path: action.path || ".",
            command: action.command,
            url: action.url,
            port: action.port,
            terminalId,
            source: "agent",
            approved: true,
            preset: settings.permissionPreset
          });
          patchSessionMemory({
            activePreviewUrl: result.url,
            previewMode: result.mode
          });
          return { ok: true, output: result };
        } catch {
          const result = await window.lumen.preview.start({
            path: action.path || ".",
            entry: action.entry || "index.html",
            port: action.port,
            source: "agent",
            approved: true,
            preset: settings.permissionPreset,
            command: action.command
          });
          patchSessionMemory({
            activePreviewUrl: result.url,
            previewMode: result.mode
          });
          return { ok: true, output: result };
        }
      }
      case "preview_status": {
        const result = await window.lumen.preview.status();
        return { ok: true, output: result };
      }
      case "preview_snapshot": {
        const status = await window.lumen.preview.status();
        const result = status.browser.connected
          ? await window.lumen.preview.browserSnapshot({
              source: "agent",
              approved: true,
              preset: settings.permissionPreset
            })
          : (
              await window.lumen.preview.browserConnect({
                url: action.url || status.url,
                source: "agent",
                approved: true,
                preset: settings.permissionPreset
              })
            ).snapshot;
        return { ok: true, output: result };
      }
      case "preview_screenshot": {
        const status = await window.lumen.preview.status();
        if (!status.browser.connected) {
          await window.lumen.preview.browserConnect({
            url: action.url || status.url,
            source: "agent",
            approved: true,
            preset: settings.permissionPreset
          });
        }
        const result = await window.lumen.preview.browserScreenshot({
          url: action.url,
          source: "agent",
          approved: true,
          preset: settings.permissionPreset
        });
        return { ok: true, output: result };
      }
      case "preview_click": {
        const status = await window.lumen.preview.status();
        if (!status.browser.connected) {
          await window.lumen.preview.browserConnect({
            url: action.url || status.url,
            source: "agent",
            approved: true,
            preset: settings.permissionPreset
          });
        }
        const result = await window.lumen.preview.browserClick({
          selector: action.selector || "",
          url: action.url,
          source: "agent",
          approved: true,
          preset: settings.permissionPreset
        });
        return { ok: true, output: result };
      }
      case "preview_type": {
        const status = await window.lumen.preview.status();
        if (!status.browser.connected) {
          await window.lumen.preview.browserConnect({
            url: action.url || status.url,
            source: "agent",
            approved: true,
            preset: settings.permissionPreset
          });
        }
        const result = await window.lumen.preview.browserType({
          selector: action.selector || "",
          text: action.text || "",
          url: action.url,
          source: "agent",
          approved: true,
          preset: settings.permissionPreset
        });
        return { ok: true, output: result };
      }
      case "preview_press": {
        const status = await window.lumen.preview.status();
        if (!status.browser.connected) {
          await window.lumen.preview.browserConnect({
            url: action.url || status.url,
            source: "agent",
            approved: true,
            preset: settings.permissionPreset
          });
        }
        const result = await window.lumen.preview.browserPress({
          key: action.key || "Enter",
          url: action.url,
          source: "agent",
          approved: true,
          preset: settings.permissionPreset
        });
        return { ok: true, output: result };
      }
      case "git_status": {
        const result = await window.lumen.git.status();
        return { ok: true, output: result };
      }
      case "git_diff": {
        const result = await window.lumen.git.diff({ path: action.path, staged: action.staged });
        return { ok: true, output: result.diff };
      }
      case "git_stage": {
        await window.lumen.git.stage({ paths: action.paths || (action.path ? [action.path] : []) });
        return { ok: true, output: "staged" };
      }
      case "git_unstage": {
        await window.lumen.git.unstage({ paths: action.paths || (action.path ? [action.path] : []) });
        return { ok: true, output: "unstaged" };
      }
      case "git_commit": {
        const result = await window.lumen.git.commit({ message: action.message || "Lumen IDE commit", approved: true });
        return { ok: true, output: result.hash };
      }
      case "git_push": {
        await window.lumen.git.push({ approved: true });
        return { ok: true, output: "pushed" };
      }
      default:
        return { ok: false, error: "Unsupported action" };
    }
  };

  const runRecoveryPolicies = async (
    failedActions: Array<{ action: AgentAction; result: { ok: boolean; error?: string; output?: unknown } }>
  ) => {
    if (!failedActions.length) return;
    setAgentPhase("recover");
    incrementRecoveryAttempt();
    const attempt = useAppStore.getState().recoveryAttempt;
    const knownBlockers = new Set(useAppStore.getState().sessionMemory.knownBlockers || []);
    const policyExecutionCount = new Map<string, number>();
    let recoveryFailures = 0;
    patchFirstNodeByPhase("recover", "running", `Running recovery policies (attempt ${attempt}).`);
    appendTimeline(
      createTimelineEntry({
        phase: "recover",
        status: "running",
        title: "Recovery policies started",
        detail: `${failedActions.length} failed action(s), attempt ${attempt}`,
        source: "agent"
      })
    );

    for (const failed of failedActions) {
      const rawFailure = `${failed.result.error || ""}\n${String(failed.result.output || "")}`.trim();
      let recovered = false;
      let retryCommand = failed.action.type === "run_cmd" ? String(failed.action.command || "") : "";
      if (helperConnection?.model && !settings.lowResourceMode) {
        try {
          const helperSummary = await streamToText(
            [
              {
                role: "system",
                content: [
                  "You are Lumen helper runtime analyzer.",
                  "Return max 4 concise bullet lines.",
                  "Focus on root cause and next local command."
                ].join("\n")
              },
              {
                role: "user",
                content: rawFailure.slice(0, 10000)
              }
            ],
            {
              includeReasoning: false,
              modelRole: "helper",
              helperTask: "terminal_summary",
              statusLabel: `Helper failure summary: ${helperConnection.model}`
            }
          );
          if (helperSummary.trim()) {
            pushMessage("system", `Recovery summary:\n${helperSummary.trim()}`);
          }
        } catch {
          // Helper summaries are best-effort and should never block recovery.
        }
      }

      const suggestions = deriveRecoverySuggestions({
        failedAction: failed.action,
        error: failed.result.error,
        output: failed.result.output,
        hasPendingChanges: useAppStore.getState().pendingChanges.length > 0,
        recoveryAttempt: attempt
      });
      if (!suggestions.length) {
        recoveryFailures += 1;
        appendTimeline(
          createTimelineEntry({
            phase: "recover",
            status: "blocked",
            title: "No recovery policy matched",
            detail: failed.result.error || failed.action.reason || failed.action.type,
            source: "agent"
          })
        );
      }

      for (const suggestion of suggestions) {
        const policyAttempts = policyExecutionCount.get(suggestion.policy) || 0;
        if (policyAttempts >= 2) {
          appendTimeline(
            createTimelineEntry({
              phase: "recover",
              status: "blocked",
              title: "Recovery policy capped",
              detail: `${suggestion.policy} already attempted twice in this run`,
              source: "agent"
            })
          );
          continue;
        }
        policyExecutionCount.set(suggestion.policy, policyAttempts + 1);
        knownBlockers.add(suggestion.blocker);
        appendTimeline(
          createTimelineEntry({
            phase: "recover",
            status: "running",
            title: `Recovery: ${suggestion.policy}`,
            detail: suggestion.reason,
            source: "agent"
          })
        );
        if (suggestion.policy === "localize_compile_error" && suggestion.filePath && suggestion.line) {
          const candidatePath = resolveWorkspacePath(suggestion.filePath);
          try {
            const snippet = await window.lumen.workspace.read({ path: candidatePath });
            const lines = snippet.content.split(/\r?\n/);
            const start = Math.max(0, suggestion.line - 3);
            const end = Math.min(lines.length, suggestion.line + 2);
            const context = lines
              .slice(start, end)
              .map((line, index) => `${start + index + 1}: ${line}`)
              .join("\n");
            pushMessage("system", `Recovery: localized compile error near ${fileLabel(candidatePath)}:${suggestion.line}\n${context}`);
            appendTimeline(
              createTimelineEntry({
                phase: "recover",
                status: "done",
                title: "Compile error localized",
                detail: `${fileLabel(candidatePath)}:${suggestion.line}`,
                source: "agent"
              })
            );
          } catch {
            // Ignore snippet failures.
          }
          continue;
        }

        if (suggestion.policy === "rollback_patch") {
          const latestPatch = useAppStore.getState().appliedPatchHistory.at(-1);
          if (latestPatch) {
            pushMessage(
              "system",
              `Recovery policy suggests rollback of latest patch (${latestPatch.changes.length} file change(s)) before retry.`
            );
            appendTimeline(
              createTimelineEntry({
                phase: "recover",
                status: "blocked",
                title: "Rollback suggested",
                detail: `${latestPatch.changes.length} file change(s) recommended for rollback`,
                source: "agent"
              })
            );
          }
          continue;
        }

        if (!suggestion.action) continue;
        const recoveryAction: AgentAction =
          suggestion.policy === "install_dependencies" &&
          suggestion.action.type === "run_cmd" &&
          suggestion.action.command === "pnpm install"
            ? (() => {
                const failedCommand = String(failed.action.command || "").toLowerCase();
                if (failedCommand.includes("yarn")) {
                  return { ...suggestion.action, command: "yarn install" };
                }
                if (failedCommand.includes("npm ")) {
                  return { ...suggestion.action, command: "npm install" };
                }
                return { ...suggestion.action };
              })()
            : { ...suggestion.action };

        const requirement = permissionForAction(recoveryAction);
        let approved = true;
        if (requirement.approvalRequired) {
          approved = await requestApproval(recoveryAction, requirement);
        }
        if (!approved) {
          pushMessage("system", `Recovery action denied: ${suggestion.policy}.`);
          appendTimeline(
            createTimelineEntry({
              phase: "recover",
              status: "blocked",
              title: "Recovery action denied",
              detail: suggestion.policy,
              source: "agent"
            })
          );
          continue;
        }
        const outcome = await executeAction(recoveryAction);
        if (outcome.ok) {
          pushMessage("system", `Recovery executed: ${suggestion.reason}`);
          recovered = true;
          appendTimeline(
            createTimelineEntry({
              phase: "recover",
              status: "done",
              title: "Recovery action executed",
              detail: suggestion.reason,
              source: "agent"
            })
          );

          if (suggestion.policy === "inspect_scripts" && recoveryAction.type === "read_file") {
            const scripts = parseScriptsFromPackageJson(String(outcome.output || ""));
            if (scripts.length) {
              const failedCmdLower = String(failed.action.command || "").toLowerCase();
              const targetScript =
                scripts.find((item) => failedCmdLower.includes(item.name.toLowerCase())) ||
                scripts.find((item) => item.name === "dev") ||
                scripts.find((item) => item.name === "start") ||
                scripts.find((item) => item.name === "test") ||
                scripts.find((item) => item.name === "lint");
              if (targetScript) {
                if (failedCmdLower.includes("yarn")) {
                  retryCommand = `yarn ${targetScript.name}`;
                } else if (failedCmdLower.includes("npm ")) {
                  retryCommand = `npm run ${targetScript.name}`;
                } else {
                  retryCommand = `pnpm ${targetScript.name}`;
                }
                pushMessage("system", `Recovery selected script retry: ${retryCommand}`);
              }
            }
          }

          if (suggestion.policy === "inspect_port_conflict" && retryCommand) {
            const currentPort = detectPortFromFailureText(rawFailure);
            if (currentPort >= 1000 && currentPort <= 65000) {
              const candidatePort = currentPort + 1;
              const nextCommand = withPortOverride(retryCommand, candidatePort);
              if (nextCommand && nextCommand !== retryCommand) {
                retryCommand = nextCommand;
                pushMessage("system", `Recovery port fallback selected: ${retryCommand}`);
              }
            }
          }
        } else {
          recoveryFailures += 1;
          appendTimeline(
            createTimelineEntry({
              phase: "recover",
              status: "failed",
              title: "Recovery action failed",
              detail: outcome.error || suggestion.reason,
              source: "agent"
            })
          );
        }
      }

      if (recovered && failed.action.type === "run_cmd" && retryCommand) {
        appendTimeline(
          createTimelineEntry({
            phase: "recover",
            status: "running",
            title: "Retry original command",
            detail: retryCommand,
            source: "agent"
          })
        );
        const retryOutcome = await executeAction({
          type: "run_cmd",
          command: retryCommand,
          reason: "Retry original command after recovery"
        });
        if (retryOutcome.ok) {
          appendTimeline(
            createTimelineEntry({
              phase: "recover",
              status: "done",
              title: "Original command recovered",
              detail: retryCommand,
              source: "agent"
            })
          );
          pushMessage("system", `Recovery succeeded and original command passed: ${retryCommand}`);
        } else {
          recoveryFailures += 1;
          appendTimeline(
            createTimelineEntry({
              phase: "recover",
              status: "failed",
              title: "Original command still failing",
              detail: retryOutcome.error || retryCommand,
              source: "agent"
            })
          );
        }
      }
    }
    patchSessionMemory({
      knownBlockers: Array.from(knownBlockers).slice(0, 10)
    });
    patchFirstNodeByPhase(
      "recover",
      recoveryFailures ? "blocked" : "done",
      recoveryFailures ? `${recoveryFailures} recovery step(s) still failed.` : "Recovery path completed."
    );
  };

  const patchFirstNodeByPhase = (
    phase: "verify" | "recover" | "propose" | "apply" | "summarize",
    status: "pending" | "running" | "done" | "failed" | "blocked",
    detail: string
  ) => {
    const node = useAppStore
      .getState()
      .taskGraph.find((item) => item.phase === phase);
    if (!node) return;
    patchTaskNode(node.id, { status, detail });
  };

  const runAgent = async () => {
    const goal = prompt.trim();
    if (!goal || busy) return;

    setBusy(true);
    setError("");
    setGoalObjectives([]);
    setAgentPhase("understand");
    resetRecoveryAttempt();
    pushMessage("user", goal);
    setPrompt("");
    patchSessionMemory({
      currentGoal: goal,
      verificationStatus: "idle",
      knownBlockers: [],
      lastFailedCommand: "",
      filesTouched: []
    });
    appendTimeline(
      createTimelineEntry({
        phase: "understand",
        status: "running",
        title: "Goal received",
        detail: goal,
        source: "agent"
      })
    );

    try {
      if (!allowHeuristicFallback) {
        setStreamStatus("Checking main model connection...");
        try {
          const readiness = await ensureMainModelConnected();
          if (readiness.note) {
            pushMessage("system", `Model note: ${readiness.note}`);
          } else {
            pushMessage("system", `Model ready: ${readiness.modelUsed}`);
          }
        } catch (modelError) {
          const message = modelError instanceof Error ? modelError.message : String(modelError);
          setAllowHeuristicFallback(true);
          pushMessage("system", `Main model unavailable, switching to heuristic fallback: ${message}`);
          recordAudit({
            id: makeId(),
            timestamp: new Date().toISOString(),
            action: "agent.fallback",
            detail: {
              reason: message,
              mode: "heuristic"
            }
          });
        }
      }
      setAgentPhase("scope");
      if (shouldUseDirectEditPath(goal)) {
        setAgentPhase("plan");
        const fastEdit = await proposeDirectEdit(goal);
        if (fastEdit) {
          setAgentPhase("propose");
          const pendingList = [
            {
              id: fastEdit.pendingChange.id,
              path: fastEdit.pendingChange.path,
              type: fastEdit.pendingChange.type,
              diff: fastEdit.pendingChange.diff,
              previousContent: fastEdit.pendingChange.previousContent,
              nextContent: fastEdit.pendingChange.nextContent,
              existedBefore: fastEdit.pendingChange.existedBefore
            }
          ];
          setPlanLines([
            `FAST EDIT: ${fileLabel(fastEdit.pendingChange.path)}`,
            "CONTEXT: use active file and nearby imports",
            "PROPOSE: generate one pending diff immediately",
            "APPLY: only after explicit approval"
          ]);
          setGoalObjectives([
            `Edit ${fileLabel(fastEdit.pendingChange.path)} directly`,
            "Generate minimal diff for requested change",
            "Run optional verification command",
            "Apply only after explicit approval"
          ]);
          setPendingChanges(pendingList);
          recordAudit({
            id: makeId(),
            timestamp: new Date().toISOString(),
            action: "agent.fast_edit",
            detail: {
              path: fastEdit.pendingChange.path,
              relatedFiles: fastEdit.relatedPaths
            }
          });
          patchSessionMemory({
            filesTouched: [fastEdit.pendingChange.path],
            verificationStatus: shouldRunVerify(reasoningLevel, goal, pendingList.length) ? "pending" : "skipped"
          });

          let verifyResult: { ok: boolean; output?: unknown; error?: string } | null = null;
          const shouldVerify = shouldRunVerify(reasoningLevel, goal, pendingList.length);
          if (shouldVerify) {
            setAgentPhase("verify");
            const verifyAction: AgentAction = {
              type: "run_cmd",
              command: "pnpm test --if-present",
              reason: "VERIFY step after fast edit"
            };
            const verifyRequirement = permissionForAction(verifyAction);
            let verifyApproved = true;
            if (verifyRequirement.approvalRequired) {
              verifyApproved = await requestApproval(verifyAction, verifyRequirement);
            }
            if (verifyApproved) {
              verifyResult = await executeAction(verifyAction);
              recordAudit({
                id: makeId(),
                timestamp: new Date().toISOString(),
                action: "agent.verify",
                detail: { ok: verifyResult.ok, path: fastEdit.pendingChange.path }
              });
              patchSessionMemory({
                verificationStatus: verifyResult.ok ? "passed" : "failed",
                lastFailedCommand: verifyResult.ok ? "" : verifyAction.command || "",
                knownBlockers: verifyResult.ok ? [] : [verifyResult.error || "Verification failed"]
              });
            } else {
              patchSessionMemory({ verificationStatus: "skipped" });
            }
          }

          pushMessage(
            "assistant",
            `${fastEdit.summary}${fastEdit.relatedPaths.length ? ` Context: ${fastEdit.relatedPaths.map(fileLabel).join(", ")}.` : ""}${
              verifyResult ? ` Verify: ${verifyResult.ok ? "pass" : "fail"}.` : ""
            }`,
            {
              reasoning: reasoningLevel,
              model: chatModel.trim() || settings.model
            }
          );
          setAgentPhase("summarize");
          patchFirstNodeByPhase("summarize", "done", "Fast edit summary ready.");
          return;
        }
      }

      setAgentPhase("plan");
      const plannerContext = await collectPlannerContext(goal);
      const helperMiniPlan = await draftMiniPlanWithHelper(goal, plannerContext);
      if (helperMiniPlan.length) {
        setPlanLines(helperMiniPlan);
      }
      let actions = await planActions(goal, plannerContext);
      setTaskGraph(createExecutionTaskGraph(goal, actions));
      const objectives = await draftObjectivesWithHelper(goal, plannerContext, actions);
      setGoalObjectives(objectives);
      appendTimeline(
        createTimelineEntry({
          phase: "plan",
          status: "done",
          title: "Objectives drafted",
          detail: objectives.slice(0, 3).join(" | "),
          source: "agent"
        })
      );

      setAgentPhase("execute");
      let loopResult = await runAutonomousLoop({
        goal,
        actions,
        onlineMode: settings.onlineMode,
        executeTool: executeAction,
        requestApproval,
        log: (entry) => {
          if (!shouldMirrorLoopAudit(entry.action)) return;
          recordAudit({
            id: makeId(),
            timestamp: entry.timestamp,
            action: entry.action,
            detail: entry.detail
          });
        }
      });

      if (isBuildIntent(goal) && loopResult.pendingChanges.length === 0) {
        setAgentPhase("recover");
        incrementRecoveryAttempt();
        pushMessage("system", "Planner produced no file changes. Switching to scaffold build mode.");
        actions = await buildScaffoldActions(goal);
        setTaskGraph(createExecutionTaskGraph(goal, actions));
        setAgentPhase("execute");
        loopResult = await runAutonomousLoop({
          goal,
          actions,
          onlineMode: settings.onlineMode,
          executeTool: executeAction,
          requestApproval,
          log: (entry) => {
            if (!shouldMirrorLoopAudit(entry.action)) return;
            recordAudit({
              id: makeId(),
              timestamp: entry.timestamp,
              action: entry.action,
              detail: entry.detail
            });
          }
        });
      }

      let verifyResult = loopResult.verifyResult;
      const shouldVerify = shouldRunVerify(reasoningLevel, goal, loopResult.pendingChanges.length);
      if (shouldVerify) {
        setAgentPhase("verify");
        const verifyAction: AgentAction = {
          type: "run_cmd",
          command: "pnpm test --if-present",
          reason: "VERIFY step after proposed changes"
        };
        const verifyRequirement = permissionForAction(verifyAction);
        let verifyApproved = true;
        if (verifyRequirement.approvalRequired) {
          verifyApproved = await requestApproval(verifyAction, verifyRequirement);
        }
        if (verifyApproved) {
          patchSessionMemory({ verificationStatus: "pending" });
          verifyResult = await executeAction(verifyAction);
          recordAudit({
            id: makeId(),
            timestamp: new Date().toISOString(),
            action: "agent.verify",
            detail: { ok: verifyResult.ok }
          });
          patchSessionMemory({
            verificationStatus: verifyResult.ok ? "passed" : "failed",
            lastFailedCommand: verifyResult.ok ? "" : verifyAction.command || "",
            knownBlockers: verifyResult.ok ? [] : [verifyResult.error || "Verification failed"]
          });
          patchFirstNodeByPhase(
            "verify",
            verifyResult.ok ? "done" : "failed",
            verifyResult.ok ? "Verification checks passed." : verifyResult.error || "Verification failed."
          );
        } else {
          verifyResult = { ok: false, error: "Verification command denied by user" };
          patchSessionMemory({
            verificationStatus: "skipped",
            knownBlockers: ["Verification command denied by user"]
          });
          patchFirstNodeByPhase("verify", "blocked", "Verification was denied by user.");
        }
      } else {
        patchSessionMemory({ verificationStatus: "skipped" });
        patchFirstNodeByPhase("verify", "blocked", "Verification skipped by reasoning policy.");
      }

      const fallbackEdit = await proposeDirectEdit(goal).catch((fallbackError) => {
        pushMessage("system", fallbackError instanceof Error ? fallbackError.message : "Direct edit fallback failed.");
        return null;
      });
      const allPendingChanges = fallbackEdit
        ? [...loopResult.pendingChanges, fallbackEdit.pendingChange]
        : loopResult.pendingChanges;

      const failedActions = loopResult.actionResults.filter((item) => !item.result.ok && !item.skipped);
      await runRecoveryPolicies(failedActions);
      const failedCommand = failedActions.find((item) => item.action.type === "run_cmd")?.action.command || "";
      patchSessionMemory({
        filesTouched: allPendingChanges.map((change) => change.path),
        lastFailedCommand: failedCommand,
        knownBlockers: failedActions.map(
          (item) => item.result.error || item.action.reason || `${item.action.type} failed`
        )
      });

      setPlanLines(loopResult.plan);
      setTaskGraph(applyActionResultsToTaskGraph(useAppStore.getState().taskGraph || [], loopResult.actionResults));
      setAgentPhase("propose");
      setPendingChanges(
        allPendingChanges.map((change) => ({
          id: change.id,
          path: change.path,
          type: change.type,
          diff: change.diff,
          previousContent: change.previousContent,
          nextContent: change.nextContent,
          existedBefore: change.existedBefore
        }))
      );
      patchFirstNodeByPhase(
        "propose",
        allPendingChanges.length ? "done" : "blocked",
        allPendingChanges.length
          ? `${allPendingChanges.length} pending proposal change(s) ready for review.`
          : "No pending changes were produced."
      );
      patchFirstNodeByPhase(
        "apply",
        allPendingChanges.length ? "pending" : "blocked",
        allPendingChanges.length ? "Waiting for explicit apply approval." : "No change set to apply."
      );

      const assistantReply = buildFastSummary(
        goal,
        actions,
        loopResult.actionResults,
        allPendingChanges.length,
        verifyResult
      );

      pushMessage("assistant", assistantReply, {
        reasoning: reasoningLevel,
        model: chatModel.trim() || settings.model
      });
      setAgentPhase("summarize");
      patchFirstNodeByPhase("summarize", "done", "Run summarized for user.");
    } catch (nextError) {
      const message = nextError instanceof Error ? nextError.message : "Agent run failed";
      setError(message);
      setAgentPhase("recover");
      incrementRecoveryAttempt();
      patchSessionMemory({
        verificationStatus: "failed",
        knownBlockers: [message]
      });
      appendTimeline(
        createTimelineEntry({
          phase: "recover",
          status: "failed",
          title: "Agent run failed",
          detail: message,
          source: "agent"
        })
      );
      pushMessage("system", message);
    } finally {
      setBusy(false);
      setStreamStatus("");
      setTimeout(() => promptInputRef.current?.focus(), 0);
    }
  };

  const selectedPendingChanges = useMemo(
    () => pendingChanges.filter((change) => selectedChangeIds.includes(change.id)),
    [pendingChanges, selectedChangeIds]
  );
  const activePendingChange = useMemo(
    () => pendingChanges.find((change) => change.id === activeChangeId) || selectedPendingChanges[0] || pendingChanges[0] || null,
    [activeChangeId, pendingChanges, selectedPendingChanges]
  );
  const activePendingHunks = useMemo(
    () => (activePendingChange ? buildHunkMeta(activePendingChange.diff) : []),
    [activePendingChange]
  );
  const activeSelectedHunkIds = useMemo(() => {
    if (!activePendingChange) return [];
    const selected = selectedHunksByChange[activePendingChange.id];
    if (selected && selected.length) return selected;
    return activePendingHunks.map((hunk) => hunk.id);
  }, [activePendingChange, activePendingHunks, selectedHunksByChange]);
  const selectedChangeCountWithHunks = useMemo(
    () =>
      selectedPendingChanges.filter((change) => {
        const hunks = buildHunkMeta(change.diff);
        if (!hunks.length) return true;
        const selected = selectedHunksByChange[change.id] || [];
        return selected.length > 0;
      }).length,
    [selectedPendingChanges, selectedHunksByChange]
  );
  const latestAppliedPatchSet = appliedPatchHistory.at(-1) || null;

  const applyPendingChanges = async () => {
    if (!selectedPendingChanges.length) return;
    if (!selectedChangeCountWithHunks) return;
    if (!window.confirm(`Apply ${selectedChangeCountWithHunks} selected change(s)?`)) return;
    setAgentPhase("apply");
    patchFirstNodeByPhase("apply", "running", "Applying selected proposal changes to workspace.");

    const nextPending: typeof pendingChanges = [];
    const appliedChanges: typeof pendingChanges = [];
    const conflictPaths: string[] = [];

    for (const change of pendingChanges) {
      if (!selectedChangeIds.includes(change.id)) {
        nextPending.push(change);
        continue;
      }

      if (!isPathInsideWorkspace(getWorkspaceRoot(), change.path)) {
        conflictPaths.push(change.path);
        continue;
      }

      let liveContent = "";
      let liveExists = true;
      try {
        liveContent = (await window.lumen.workspace.read({ path: change.path })).content;
      } catch {
        liveContent = "";
        liveExists = false;
      }

      if (!liveExists && change.type === "delete") {
        appliedChanges.push({
          ...change,
          nextContent: "",
          diff: buildDiff(change.path, change.previousContent, "")
        });
        continue;
      }

      if (liveContent !== change.previousContent) {
        const targetContent = change.type === "delete" ? "" : change.nextContent;
        nextPending.push({
          ...change,
          previousContent: liveContent,
          existedBefore: liveExists,
          diff: buildDiff(change.path, liveContent, targetContent)
        });
        conflictPaths.push(change.path);
        continue;
      }

      const hunks = buildHunkMeta(change.diff);
      const selectedHunkIds = hunks.length
        ? (selectedHunksByChange[change.id] || []).filter((id) => hunks.some((hunk) => hunk.id === id))
        : [];
      if (hunks.length && selectedHunkIds.length === 0) {
        nextPending.push(change);
        continue;
      }

      const allHunksSelected = !hunks.length || selectedHunkIds.length === hunks.length;
      const fullTarget = change.type === "delete" ? "" : change.nextContent;
      let applyTarget = fullTarget;

      if (!allHunksSelected) {
        const selectedPatch = buildPatchFromHunks(change.diff, selectedHunkIds);
        const partialTarget = selectedPatch ? applyPatch(change.previousContent, selectedPatch) : change.previousContent;
        if (partialTarget === false) {
          throw new Error(`Could not apply selected hunks for ${fileLabel(change.path)}.`);
        }
        applyTarget = partialTarget;
      }

      if (applyTarget !== change.previousContent) {
        if (change.type === "delete" && applyTarget === "") {
          await window.lumen.workspace.delete({
            path: change.path,
            source: "agent_apply",
            approved: true,
            preset: settings.permissionPreset
          });
        } else {
          await window.lumen.workspace.write({
            path: change.path,
            content: applyTarget,
            source: "agent_apply",
            approved: true,
            preset: settings.permissionPreset
          });
        }
        appliedChanges.push({
          ...change,
          nextContent: applyTarget,
          diff: buildDiff(change.path, change.previousContent, applyTarget)
        });
      }

      if (!allHunksSelected && applyTarget !== fullTarget) {
        nextPending.push({
          ...change,
          previousContent: applyTarget,
          existedBefore: change.existedBefore || applyTarget.length > 0,
          diff: buildDiff(change.path, applyTarget, fullTarget)
        });
      }
    }

    if (!appliedChanges.length) {
      patchFirstNodeByPhase("apply", "blocked", "No selected changes were applied.");
      return;
    }

    setPendingChanges(nextPending);
    pushAppliedPatchSet({
      id: makeId(),
      timestamp: new Date().toISOString(),
      changes: appliedChanges
    });
    await refreshTree();
    if (appliedChanges.length === 1 && appliedChanges[0].type === "write") {
      await openFile(appliedChanges[0].path);
    }
    patchSessionMemory({
      filesTouched: appliedChanges.map((change) => change.path),
      knownBlockers: []
    });
    appendTimeline(
      createTimelineEntry({
        phase: "apply",
        status: "done",
        title: "Patch applied",
        detail: `${appliedChanges.length} selected file change(s) written to workspace`,
        source: "agent"
      })
    );
    if (conflictPaths.length) {
      appendTimeline(
        createTimelineEntry({
          phase: "apply",
          status: "blocked",
          title: "Apply conflicts detected",
          detail: `${conflictPaths.length} file(s) changed since proposal and were kept pending`,
          source: "agent"
        })
      );
      pushMessage(
        "system",
        `Skipped ${conflictPaths.length} change(s) because files changed since proposal: ${conflictPaths
          .map(fileLabel)
          .join(", ")}. Review refreshed diffs before applying.`
      );
    }
    pushMessage(
      "system",
      `Applied ${appliedChanges.length} change(s). ${nextPending.length ? `${nextPending.length} proposal(s) still pending.` : ""}`.trim()
    );
    patchFirstNodeByPhase(
      "apply",
      nextPending.length ? "blocked" : "done",
      nextPending.length
        ? `${appliedChanges.length} change(s) applied, ${nextPending.length} still pending.`
        : `${appliedChanges.length} change(s) applied successfully.`
    );
  };

  useEffect(() => {
    if (!pendingChanges.length) {
      autoApplyTriggeredRef.current = false;
      return;
    }
    if (!autoApproveActions || agentMode !== "live_build" || busy || autoApplyTriggeredRef.current) return;
    if (!selectedChangeCountWithHunks) return;
    autoApplyTriggeredRef.current = true;
    queueMicrotask(() => {
      void applyPendingChanges().finally(() => {
        autoApplyTriggeredRef.current = false;
      });
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingChanges, autoApproveActions, agentMode, busy, selectedChangeCountWithHunks]);

  const rollbackLastApply = async () => {
    if (!latestAppliedPatchSet) return;
    if (!window.confirm(`Rollback ${latestAppliedPatchSet.changes.length} applied change(s)?`)) return;
    setAgentPhase("recover");

    for (const change of latestAppliedPatchSet.changes) {
      if (change.type === "delete") {
        await window.lumen.workspace.write({
          path: change.path,
          content: change.previousContent,
          source: "agent_apply",
          approved: true,
          preset: settings.permissionPreset
        });
        continue;
      }

      if (change.existedBefore) {
        await window.lumen.workspace.write({
          path: change.path,
          content: change.previousContent,
          source: "agent_apply",
          approved: true,
          preset: settings.permissionPreset
        });
      } else {
        await window.lumen.workspace.delete({
          path: change.path,
          source: "agent_apply",
          approved: true,
          preset: settings.permissionPreset
        });
      }
    }

    await refreshTree();
    popAppliedPatchSet();
    patchSessionMemory({
      filesTouched: latestAppliedPatchSet.changes.map((change) => change.path)
    });
    appendTimeline(
      createTimelineEntry({
        phase: "recover",
        status: "done",
        title: "Rollback completed",
        detail: `${latestAppliedPatchSet.changes.length} file change(s) reverted`,
        source: "agent"
      })
    );
    pushMessage("system", "Rolled back the last applied patch.");
    patchFirstNodeByPhase("apply", "blocked", "Latest applied patch was rolled back.");
  };

  const diffPreview = useMemo(() => {
    if (activePendingChange) {
      const selectedHunks = activeSelectedHunkIds;
      const partial = buildPatchFromHunks(activePendingChange.diff, selectedHunks);
      return partial || activePendingChange.diff;
    }
    return selectedPendingChanges.map((change) => change.diff).join("\n");
  }, [activePendingChange, activeSelectedHunkIds, selectedPendingChanges]);
  const modelOptions = useMemo(
    () => Array.from(new Set([chatModel, settings.model, ...(settings.recentModels || [])].filter(Boolean))),
    [chatModel, settings.model, settings.recentModels]
  );

  return (
    <div className="flex h-full flex-col">
      <div className="border-b border-border px-3 py-2">
        <div className="mb-1 text-[11px] uppercase tracking-wide text-muted">AI Agent</div>
        <div className="mb-2 text-[11px] text-muted">
          Main: {chatModel.trim() || settings.model}
          {helperConnection?.model ? ` · Helper: ${helperConnection.model}` : ""}
          {` · Profile: ${agentProfileLabel(settings.agentProfile)}`}
        </div>
        <div className="mb-2 text-[10px] text-muted">
          {agentSkillSummary(settings.agentProfile)} · Helper preset: {helperTaskPresetLabel(settings.helperTaskPreset)}
        </div>
        <div className="mb-2 flex flex-wrap items-center gap-1.5 text-[10px]">
          {(["understand", "scope", "plan", "execute", "verify", "recover", "propose", "apply", "summarize"] as const).map((phase) => (
            <span
              key={phase}
              className={`rounded border px-1.5 py-0.5 uppercase ${
                agentPhase === phase ? "border-accent text-accent bg-accent/10" : "border-border text-muted"
              }`}
            >
              {phase}
            </span>
          ))}
        </div>
        {showPhaseMessage && (
          <div className="mb-2 text-[11px] text-accent">
            {agentPhase.toUpperCase()}: {phaseMessage}
          </div>
        )}
        <div className="grid grid-cols-2 gap-2 text-[11px]">
          <label className="block">
            <div className="mb-1 text-muted">Chat Model</div>
            <input
              list="agent-models"
              className="h-8 w-full rounded border border-border bg-black/20 px-2 text-xs"
              value={chatModel}
              onChange={(event) => setChatModel(event.target.value)}
            />
            <datalist id="agent-models">
              {modelOptions.map((model) => (
                <option key={model} value={model} />
              ))}
            </datalist>
          </label>
          <label className="block">
            <div className="mb-1 text-muted">Reasoning</div>
            <select
              className="h-8 w-full rounded border border-border bg-black/20 px-2 text-xs"
              value={reasoningLevel}
              onChange={(event) => setReasoningLevel(event.target.value as ReasoningLevel)}
            >
              <option value="low">Low</option>
              <option value="medium">Medium</option>
              <option value="high">High</option>
              <option value="extra_high">Extra High</option>
            </select>
          </label>
        </div>
        <div className="mt-2 flex items-center gap-3 text-[11px]">
          <span className="rounded border border-border px-2 py-1 text-[10px] uppercase text-muted">
            Trust: {formatTrustPreset(settings.permissionPreset)}
          </span>
          <Button
            onClick={() => {
              const nextMode = agentMode === "live_build" ? "manual" : "live_build";
              setAgentMode(nextMode);
            }}
          >
            {agentMode === "live_build" ? "Stop Live Build" : "Start Live Build"}
          </Button>
          <label className="flex items-center gap-1.5">
            <input type="checkbox" checked={showPlan} onChange={(event) => setShowPlan(event.target.checked)} />
            <span>Show Plan</span>
          </label>
          <label className="flex items-center gap-1.5">
            <input
              type="checkbox"
              checked={allowHeuristicFallback}
              onChange={(event) => setAllowHeuristicFallback(event.target.checked)}
            />
            <span>Allow heuristic fallback</span>
          </label>
          <label className={`flex items-center gap-1.5 ${canAutoApprove ? "" : "opacity-60"}`}>
            <input
              type="checkbox"
              checked={autoApproveActions}
              disabled={!canAutoApprove}
              onChange={(event) => setAutoApproveActions(event.target.checked)}
            />
            <span>Auto-approve actions</span>
          </label>
          <span className="text-muted">Recoveries: {recoveryAttempt}</span>
        </div>
      </div>

      <div ref={transcriptRef} className="lumen-scroll flex-1 overflow-auto p-2">
        {messages.length === 0 && (
          <div className="mb-2 rounded border border-border bg-black/20 p-2 text-[11px] text-muted">
            Agent loop: PLAN → EXECUTE → VERIFY → PROPOSE → APPLY
          </div>
        )}
        {messages.map((line) => (
          <div
            key={line.id}
            className={`mb-2 flex ${line.role === "assistant" ? "justify-end" : line.role === "user" ? "justify-start" : "justify-center"}`}
          >
            <div
              className={`max-w-[92%] rounded border p-2 text-[11px] ${
                line.role === "assistant"
                  ? "border-accent/40 bg-accent/5"
                  : line.role === "user"
                    ? "border-border bg-black/20"
                    : "border-border bg-black/25"
              }`}
            >
            <div className="mb-1 flex items-center justify-between gap-2">
              <div className="text-[10px] uppercase text-muted">{line.role}</div>
              {line.role === "assistant" && line.meta && (
                <div className="flex items-center gap-1">
                  {line.meta.reasoning && (
                    <span className="rounded border border-accent/40 bg-accent/10 px-1.5 py-0.5 text-[10px] text-accent">
                      reasoning: {line.meta.reasoning.replace("_", " ")}
                    </span>
                  )}
                  {line.meta.model && (
                    <span className="rounded border border-border px-1.5 py-0.5 text-[10px] text-muted">
                      model: {line.meta.model}
                    </span>
                  )}
                </div>
              )}
            </div>
            <div className="whitespace-pre-wrap break-words">{line.text}</div>
          </div>
          </div>
        ))}

        {showPlan && planLines.length > 0 && (
          <div className="mb-2 rounded border border-border bg-black/20 p-2 text-[11px]">
            <div className="mb-1 text-[10px] uppercase text-muted">Plan</div>
            <ol className="list-decimal pl-4">
              {planLines.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ol>
          </div>
        )}

        {showPlan && goalObjectives.length > 0 && (
          <div className="mb-2 rounded border border-border bg-black/20 p-2 text-[11px]">
            <div className="mb-1 text-[10px] uppercase text-muted">Objectives</div>
            <ol className="list-decimal pl-4">
              {goalObjectives.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ol>
          </div>
        )}

        {taskGraph.length > 0 && (
          <div className="mb-2 rounded border border-border bg-black/20 p-2 text-[11px]">
            <div className="mb-1 text-[10px] uppercase text-muted">Task Graph</div>
            <div className="space-y-1">
              {taskGraph.map((node) => (
                <div key={node.id} className="flex items-center justify-between gap-2 rounded border border-border/50 px-2 py-1">
                  <div className="min-w-0 truncate">{node.id}. {node.title}</div>
                  <div className="flex items-center gap-1">
                    <span className="rounded border border-border px-1.5 py-0.5 text-[10px] text-muted">{node.confidence}</span>
                    <span className="rounded border border-border px-1.5 py-0.5 text-[10px] uppercase text-muted">{node.status}</span>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {pendingChanges.length > 0 && (
          <div className="mb-2 rounded border border-accent/40 bg-accent/5 p-2 text-[11px]">
            <div className="mb-2 flex items-center justify-between gap-2">
              <div className="text-[10px] uppercase text-accent">Patch Review</div>
              <div className="text-[10px] text-muted">
                {selectedChangeCountWithHunks}/{pendingChanges.length} selected
              </div>
            </div>
            <div className="mb-2 space-y-1 rounded border border-border bg-black/20 p-2">
              {pendingChanges.map((change) => {
                const selected = selectedChangeIds.includes(change.id);
                return (
                  <label key={change.id} className="flex cursor-pointer items-center justify-between gap-2 rounded border border-transparent px-2 py-1 hover:border-border">
                    <div className="flex min-w-0 items-center gap-2">
                      <input
                        type="checkbox"
                        checked={selected}
                        onChange={() => toggleChangeSelection(change.id)}
                      />
                      <button
                        type="button"
                        className={`truncate text-left ${activePendingChange?.id === change.id ? "text-accent" : "text-text"}`}
                        onClick={() => setActiveChangeId(change.id)}
                      >
                        {fileLabel(change.path)}
                      </button>
                    </div>
                    <span className="text-[10px] uppercase text-muted">{change.type}</span>
                  </label>
                );
              })}
            </div>
            {activePendingChange && activePendingHunks.length > 0 && (
              <div className="mb-2 rounded border border-border bg-black/25 p-2">
                <div className="mb-1 flex items-center justify-between">
                  <div className="text-[10px] uppercase text-muted">Hunks · {fileLabel(activePendingChange.path)}</div>
                  <div className="flex gap-1">
                    <Button onClick={() => setAllHunksSelected(activePendingChange.id, true)}>All Hunks</Button>
                    <Button onClick={() => setAllHunksSelected(activePendingChange.id, false)}>Clear Hunks</Button>
                  </div>
                </div>
                <div className="space-y-1">
                  {activePendingHunks.map((hunk) => {
                    const selected = activeSelectedHunkIds.includes(hunk.id);
                    return (
                      <label
                        key={`${activePendingChange.id}-${hunk.id}`}
                        className="block cursor-pointer rounded border border-transparent px-2 py-1 hover:border-border"
                      >
                        <div className="mb-1 flex items-center gap-2">
                          <input
                            type="checkbox"
                            checked={selected}
                            onChange={() => toggleHunkSelection(activePendingChange.id, hunk.id)}
                          />
                          <span className="text-[10px] text-muted">{hunk.header}</span>
                          <span className="text-[10px] text-good">+{hunk.added}</span>
                          <span className="text-[10px] text-bad">-{hunk.removed}</span>
                        </div>
                        {hunk.preview && (
                          <pre className="lumen-scroll max-h-20 overflow-auto whitespace-pre-wrap break-words rounded border border-border bg-black/30 p-2 text-[10px] text-muted">
                            {redactSecrets(hunk.preview)}
                          </pre>
                        )}
                      </label>
                    );
                  })}
                </div>
              </div>
            )}
            <pre className="lumen-scroll max-h-56 overflow-auto whitespace-pre-wrap break-words rounded border border-border bg-black/30 p-2">
              {redactSecrets(diffPreview)}
            </pre>
            <div className="mt-2 flex gap-2">
              <Button onClick={() => void applyPendingChanges()} disabled={!selectedChangeCountWithHunks}>
                Apply Selected
              </Button>
              <Button
                onClick={() => setSelectedChangeIds(pendingChanges.map((change) => change.id))}
                disabled={selectedPendingChanges.length === pendingChanges.length}
              >
                Select All
              </Button>
              <Button
                onClick={() => {
                  clearPendingChanges();
                  patchFirstNodeByPhase("propose", "blocked", "Proposal discarded by user.");
                  patchFirstNodeByPhase("apply", "blocked", "Apply cancelled because proposal was discarded.");
                  appendTimeline(
                    createTimelineEntry({
                      phase: "propose",
                      status: "blocked",
                      title: "Patch discarded",
                      detail: "Pending proposal was cleared without apply",
                      source: "agent"
                    })
                  );
                }}
              >
                Discard
              </Button>
            </div>
          </div>
        )}

        {appliedPatchHistory.length > 0 && (
          <div className="mb-2 rounded border border-border bg-black/20 p-2 text-[11px]">
            <div className="mb-1 text-[10px] uppercase text-muted">Applied Patch History</div>
            <div className="mb-2 text-muted">
              {appliedPatchHistory.length} patch set(s) recorded in this session.
            </div>
            {latestAppliedPatchSet && (
              <div className="mb-2 text-muted">
                Latest patch: {latestAppliedPatchSet.changes.length} file change(s) at{" "}
                {new Date(latestAppliedPatchSet.timestamp).toLocaleTimeString()}.
              </div>
            )}
            <div className="flex gap-2">
              <Button onClick={() => void rollbackLastApply()} disabled={!latestAppliedPatchSet}>
                Rollback Latest
              </Button>
              <Button onClick={() => clearAppliedPatchHistory()}>Clear History</Button>
            </div>
          </div>
        )}
      </div>

      <div className="space-y-2 border-t border-border p-2">
        {approval && (
          <div className="rounded border border-warn/60 bg-warn/10 p-2 text-[11px]">
            <div className="mb-1 text-[10px] uppercase text-warn">Approval Pending</div>
            <div className="mb-2 whitespace-pre-wrap break-words text-text">
              {approval.action.type} · {approval.requirement.reason}
            </div>
            <div className="flex gap-2">
              <Button onClick={approveCurrentApproval}>Approve Action</Button>
              <Button onClick={denyCurrentApproval}>Deny</Button>
            </div>
          </div>
        )}
        <Textarea
          ref={promptInputRef}
          id="agent-prompt"
          value={prompt}
          onChange={(event) => setPrompt(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && event.ctrlKey) {
              event.preventDefault();
              void runAgent();
            }
          }}
          rows={3}
          spellCheck={false}
          placeholder="Enter = new line, Ctrl+Enter = send"
        />
        {streamStatus && <div className="text-[11px] text-muted">{streamStatus}</div>}
        <div className="flex gap-2">
          <Button onClick={() => void runAgent()} disabled={busy || !prompt.trim()}>
            {busy ? "Running..." : "Run Agent"}
          </Button>
          <Button
            onClick={() => {
              setMessages([]);
              setPlanLines([]);
              clearPendingChanges();
              clearAppliedPatchHistory();
            }}
          >
            Clear
          </Button>
        </div>
        {error && <div className="text-[11px] text-bad">{error}</div>}
      </div>

      <Modal
        open={Boolean(approval)}
        title="Permission Required"
        onConfirm={approveCurrentApproval}
        onCancel={denyCurrentApproval}
        confirmLabel="Approve Action"
      >
        {approval && (
          <div className="space-y-2">
            <div>
              <span className="text-muted">Action:</span> {approval.action.type}
            </div>
            <div>
              <span className="text-muted">Reason:</span> {approval.requirement.reason}
            </div>
            <pre className="whitespace-pre-wrap break-words rounded border border-border bg-black/30 p-2 text-[11px]">
              {JSON.stringify(approval.action, null, 2)}
            </pre>
          </div>
        )}
      </Modal>
    </div>
  );
}
