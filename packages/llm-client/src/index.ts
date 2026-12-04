export type Provider = "lmstudio" | "ollama" | "custom";
export type AgentProfile = "general" | "nemoclaw";
export type HelperTaskPreset = "general" | "terminal_first" | "browser_first" | "repo_first" | "transcript_first";
export type PermissionPreset =
  | "read_only"
  | "local_edit_only"
  | "local_build_mode"
  | "preview_operator"
  | "git_operator"
  | "full_local_workspace"
  | "trusted_workspace_profile";

export type LlmConfig = {
  provider: Provider;
  baseUrl: string;
  model: string;
  apiKey: string;
  helperEnabled: boolean;
  helperUsesMainConnection: boolean;
  helperProvider: Provider;
  helperBaseUrl: string;
  helperModel: string;
  helperApiKey: string;
  onlineMode: boolean;
  compactMode: boolean;
  autoManageLocalRuntime: boolean;
  autoStopMinutes: number;
  recentModels: string[];
  helperRecentModels: string[];
  lowResourceMode: boolean;
  helperTaskPreset: HelperTaskPreset;
  permissionPreset: PermissionPreset;
  agentProfile: AgentProfile;
};

export type ChatMessage = {
  role: "system" | "user" | "assistant";
  content: string;
};

export type StreamCallbacks = {
  onDelta: (delta: string) => void;
  onDone?: () => void;
};

export const LM_STUDIO_PRESET: Omit<
  LlmConfig,
  | "helperEnabled"
  | "helperUsesMainConnection"
  | "helperProvider"
  | "helperBaseUrl"
  | "helperModel"
  | "helperApiKey"
  | "onlineMode"
  | "compactMode"
  | "recentModels"
  | "helperRecentModels"
  | "autoManageLocalRuntime"
  | "autoStopMinutes"
  | "lowResourceMode"
  | "helperTaskPreset"
  | "permissionPreset"
  | "agentProfile"
> = {
  provider: "lmstudio",
  baseUrl: "http://localhost:1234/v1",
  model: "Qwen2.5-Coder-7B-Instruct",
  apiKey: ""
};

export const OLLAMA_PRESET: Omit<
  LlmConfig,
  | "helperEnabled"
  | "helperUsesMainConnection"
  | "helperProvider"
  | "helperBaseUrl"
  | "helperModel"
  | "helperApiKey"
  | "onlineMode"
  | "compactMode"
  | "recentModels"
  | "helperRecentModels"
  | "autoManageLocalRuntime"
  | "autoStopMinutes"
  | "lowResourceMode"
  | "helperTaskPreset"
  | "permissionPreset"
  | "agentProfile"
> = {
  provider: "ollama",
  baseUrl: "http://localhost:11434/v1",
  model: "qwen2.5-coder:7b",
  apiKey: ""
};

export const NEMO_CLAW_PRESET: Partial<LlmConfig> = {
  provider: "ollama",
  baseUrl: "http://localhost:11434/v1",
  model: "qwen2.5-coder:7b",
  apiKey: "",
  helperEnabled: true,
  helperUsesMainConnection: true,
  helperProvider: "ollama",
  helperBaseUrl: "http://localhost:11434/v1",
  helperModel: "tinyllama:1.1b",
  helperApiKey: "",
  onlineMode: false,
  compactMode: true,
  autoManageLocalRuntime: true,
  autoStopMinutes: 10,
  recentModels: ["qwen2.5-coder:7b", "qwen2.5-coder:latest"],
  helperRecentModels: ["tinyllama:1.1b"],
  lowResourceMode: false,
  helperTaskPreset: "terminal_first",
  permissionPreset: "trusted_workspace_profile",
  agentProfile: "nemoclaw"
};

export function defaultLlmConfig(): LlmConfig {
  return {
    ...OLLAMA_PRESET,
    helperEnabled: true,
    helperUsesMainConnection: true,
    helperProvider: OLLAMA_PRESET.provider,
    helperBaseUrl: OLLAMA_PRESET.baseUrl,
    helperModel: "qwen2.5-coder:1.5b",
    helperApiKey: "",
    onlineMode: false,
    compactMode: true,
    autoManageLocalRuntime: true,
    autoStopMinutes: 10,
    recentModels: [LM_STUDIO_PRESET.model, OLLAMA_PRESET.model],
    helperRecentModels: ["Qwen2.5-Coder-1.5B-Instruct", "qwen2.5-coder:1.5b", OLLAMA_PRESET.model],
    lowResourceMode: false,
    helperTaskPreset: "general",
    permissionPreset: "full_local_workspace",
    agentProfile: "general"
  };
}

export function isLocalBaseUrl(baseUrl: string): boolean {
  const value = String(baseUrl || "").trim();
  if (!value) return false;
  const candidate = /^[a-z]+:\/\//i.test(value) ? value : `http://${value}`;
  try {
    const parsed = new URL(candidate);
    return ["localhost", "127.0.0.1", "::1"].includes(parsed.hostname.replace(/^\[|\]$/g, ""));
  } catch {
    return /(^|\/\/)(localhost|127\.0\.0\.1|\[::1\]|::1)(:\d+)?(\/|$)/i.test(value);
  }
}

export function canUseBaseUrl(baseUrl: string, onlineMode: boolean): boolean {
  return isLocalBaseUrl(baseUrl) || onlineMode;
}

export async function testConnection(config: Pick<LlmConfig, "baseUrl" | "model" | "apiKey" | "onlineMode">) {
  if (!canUseBaseUrl(config.baseUrl, config.onlineMode)) {
    return { ok: false, error: "Online mode is disabled for non-local endpoints." };
  }

  const baseUrl = config.baseUrl.replace(/\/$/, "");
  const response = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {})
    },
    body: JSON.stringify({
      model: config.model,
      stream: false,
      temperature: 0,
      max_tokens: 8,
      messages: [{ role: "user", content: "Reply with: pong" }]
    })
  });

  if (!response.ok) {
    return { ok: false, error: `HTTP ${response.status}` };
  }

  return { ok: true };
}

export async function streamChat(
  config: Pick<LlmConfig, "baseUrl" | "model" | "apiKey" | "onlineMode">,
  messages: ChatMessage[],
  callbacks: StreamCallbacks
): Promise<string> {
  if (!canUseBaseUrl(config.baseUrl, config.onlineMode)) {
    throw new Error("Online mode is disabled for non-local endpoints.");
  }

  const baseUrl = config.baseUrl.replace(/\/$/, "");
  const response = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {})
    },
    body: JSON.stringify({
      model: config.model,
      messages,
      stream: true,
      temperature: 0.2
    })
  });

  if (!response.ok || !response.body) {
    throw new Error(`HTTP ${response.status}`);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let fullText = "";
  let buffer = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    let endIndex = buffer.indexOf("\n\n");
    while (endIndex >= 0) {
      const packet = buffer.slice(0, endIndex);
      buffer = buffer.slice(endIndex + 2);

      for (const line of packet.split("\n")) {
        if (!line.startsWith("data:")) continue;
        const payloadText = line.slice(5).trim();
        if (!payloadText || payloadText === "[DONE]") continue;

        const json = JSON.parse(payloadText);
        const delta: string | undefined = json?.choices?.[0]?.delta?.content;
        if (delta) {
          fullText += delta;
          callbacks.onDelta(delta);
        }
      }

      endIndex = buffer.indexOf("\n\n");
    }
  }

  callbacks.onDone?.();
  return fullText;
}
