const loginForm = document.getElementById("login-form");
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
    throw new Error(payload.error || payload.message || `Request failed (${response.status})`);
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
    setStatus(`Welcome, ${payload.user.username}`, "good");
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
