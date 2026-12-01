// Shared TypeScript interfaces for EdgeCoder Desktop
// Based on verified API responses from coordinator, inference, and Ollama services.

// From :4301/health/runtime
export interface HealthRuntime {
  ok: boolean;
  coordinator: {
    provider: string;
    queued: number;
    agents: number;
    results: number;
  };
  ollama: {
    expectedProvider: string;
    host: string;
    reachable: boolean;
    version: string | null;
    modelCount: number;
    error: string | null;
  };
}

// From :4301/status
export interface CoordinatorStatus {
  queued: number;
  agents: number;
  results: number;
}

// From :4301/mesh/peers
export interface MeshPeer {
  peerId: string;
  publicKeyPem: string;
  coordinatorUrl: string;
  networkMode: "public_mesh" | "enterprise_overlay";
}

// From :4301/mesh/reputation
export interface PeerReputation {
  peerId: string;
  score: number;
}

// From :4301/identity
export interface NodeIdentity {
  peerId: string;
  publicKeyPem: string;
  coordinatorUrl: string;
  networkMode: string;
}

// From :4302/dashboard/api/overview
export interface DashboardOverview {
  activeModel: string;
  activeModelParamSize: number;
  ollamaHealthy: boolean;
  uptimeSeconds: number;
  memoryMB: number;
  nodeVersion: string;
}

// From :4302/model/list
export interface ModelInfo {
  modelId: string;
  paramSize: number;
  quantization: string;
  installed: boolean;
  active: boolean;
  source: string;
}

// From :11434/api/tags
export interface OllamaModel {
  name: string;
  model: string;
  size: number;
  digest: string;
  modified_at: string;
  details: {
    parameter_size: string;
    quantization_level: string;
    family: string;
  };
}

// From :11434/api/ps
export interface OllamaRunningModel {
  name: string;
  model: string;
  size: number;
  size_vram: number;
  digest: string;
}

// Tauri system metrics
export interface SystemMetrics {
  cpu_usage_percent: number;
  memory_used_mb: number;
  memory_total_mb: number;
  disk_used_gb: number;
  disk_total_gb: number;
}

// Task submission to POST /submit
// IDE agent tool event (rendered inline in assistant messages)
export interface ToolEvent {
  type: "tool_call" | "tool_result" | "shell_request" | "shell_output" | "diff" | "plan" | "status";
  id?: string;
  tool?: string;
  args?: Record<string, unknown>;
  requires_approval?: boolean;
  /** The "Always allow" rule this approval may keep for the project (`npm test:*`). */
  allow_rule?: string;
  /** A command line's rules, one per part (`python3 tools/x.py:*`, ...); allow_rule is the first. */
  allow_rules?: string[];
  /** Asked only because a web page was read this run (the mode would run it): may be allowed for the rest of the run. */
  web_guard?: boolean;
  /** With web_guard: the call runs a file this run changed, so the run-wide answer isn't offered. */
  runs_edited?: string;
  /** Ran (or runs) in the OS sandbox in Auto mode: project-only writes, no network. */
  sandboxed?: boolean;
  /** shell_output: what the sandbox most likely blocked. */
  sandbox_denied?: string;
  /** shell_output: the failure digest (faulting file:line, message, source lines) when the command failed at a known place. */
  digest?: string;
  /** tool_call: asks to re-run outside the sandbox after it blocked this (what it blocked). */
  sandbox_retry?: string;
  /** "Allow for this session" may answer it: what later calls it lets run ("npm test commands"). Never with web_guard. */
  allow_session?: string;
  /** Ran without asking because of an earlier "Allow for this session": what was allowed. */
  session_allowed?: string;
  result?: string;
  error?: string;
  command?: string;
  stdout?: string;
  stderr?: string;
  exit_code?: number;
  file?: string;
  hunks?: Array<{ content: string }>;
  steps?: Array<{ index: number; description: string; status: string }>;
  plan_status?: string;
  message?: string;
  approval_status?: "pending" | "approved" | "rejected";
  /** tool_call: how much of the reply's text came before it (the notes before a step vs the final answer). */
  text_at?: number;
}

// Chat message types (OpenAI-compatible, matching IDE provider-server)
export interface ChatMessage {
  id: string;
  role: "user" | "assistant" | "system";
  content: string;
  timestamp: number;
  /** Agent turn checkpoint id and the files that turn wrote (review / undo). */
  turnId?: string;
  changedFiles?: string[];
  /** A background job sent to the network from this message (its card shows progress and output). */
  networkTaskId?: string;
  /** An assistant reply written in Plan mode: the plan to approve or revise. */
  plan?: boolean;
  toolEvents?: ToolEvent[];
  /** What the reply cost and where it ran ("Network GPU · qwen3.5:9b", 0.42 cSats). */
  usage?: ReplyUsage;
  /** The web tool's searches, pages and cSats for this reply, with its numbered sources. */
  web?: import("./web-tool").WebUsage;
  /** A quiet note under the reply ("Web search needs cSats"). */
  notice?: string;
  /**
   * Saved while the reply was still streaming (turn-autosave.ts). Still set when the chat is
   * opened again: the app closed mid-reply (it shows "Interrupted" with Continue).
   */
  inProgress?: boolean;
  /**
   * The portal's `extra` for a message it holds with keys this app doesn't read (a Code turn that
   * ran in the cloud: `ranIn: "cloud"`, `steps`, `cloudNotice`, `cloudHandback`). Kept so a push
   * sends it back unchanged.
   */
  syncExtra?: Record<string, unknown>;
}

export interface ReplyUsage {
  cSats: number;
  where?: string;
  /** Frontier calls on your own key: estimated USD (billed by the provider, not in cSats). */
  usd?: number;
}

export interface Conversation {
  id: string;
  title: string;
  messages: ChatMessage[];
  createdAt: number;
  updatedAt: number;
  source?: "chat" | "editor";
  selectedModel?: string;
  /** When synced with the portal server, stores the server-side conversation ID */
  portalConversationId?: string;
  /** Archived (here or in another app, chat-cloud.ts): listed under "Archived chats" in the sidebar. */
  archived?: boolean;
  /** "web": made on the web or the phone and pulled from your account (chat-cloud.ts). */
  origin?: "web";
  /** The project folder the chat works in (a connected repo or an opened folder). */
  projectRoot?: string;
  /** Its permission mode (ask, auto-edits, auto, plan; permission-modes.ts), kept with the chat. */
  permissionMode?: import("./permission-modes").EngineMode;
  /** Code view: its Helpers switch (helpers.ts), kept with the chat; unset follows Settings' default. */
  helpers?: import("./helpers").ChatHelpers;
  /**
   * This chat's web (docs/web-tool.md): true "Web: Auto", false "Off for this chat", unset the
   * Settings default ("Search the web automatically", on unless turned off).
   */
  web?: boolean;
  /** "Web search needs cSats" was said in this chat (it's said once). */
  webCSatsNoted?: boolean;
  /**
   * Older messages summarized to save tokens (compaction.ts): the model gets `note` in place of
   * every message up to and including `throughId`. The messages stay on screen.
   */
  summary?: { note: string; throughId: string; savedTokens: number; manual: boolean; at: number };
  /** Estimated prompt tokens of the chat's last model call (the context meter). */
  contextTokens?: number;
  /**
   * Code view: where the chat left off at the end of its last turn (workstream.ts): the reply's last
   * paragraph, ~200 characters. Synced with the chat; other chats in the project see it.
   */
  handoff?: { note: string; at: number };
}

export interface ChatCompletionChunk {
  id: string;
  object: "chat.completion.chunk";
  created: number;
  model: string;
  choices: Array<{
    index: number;
    delta: { role?: string; content?: string };
    finish_reason: string | null;
  }>;
}
