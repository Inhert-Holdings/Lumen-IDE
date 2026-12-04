const http = require("node:http");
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
  const relative = pathname === "/" ? "index.html" : pathname.replace(/^\//, "");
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
      service: "lumen-launchpad-api",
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
        workspace: "Lumen Launchpad"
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
          workspace: "Lumen Launchpad"
        }
      },
      {
        "Set-Cookie": `lumen_session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400`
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
  console.log(`Lumen Launchpad running on http://127.0.0.1:${port}/`);
});
