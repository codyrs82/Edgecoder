<script lang="ts">
  import { codeReplyWhere } from "../lib/ran-note";
  import { chatSpend } from "../lib/chat-spend";
  import { NO_VISION, attachmentLabel, attachmentsText, visionFor, type AttachmentPayload } from "../lib/attachments";
  import { ChevronDown, Plus, PanelRight } from "@lucide/svelte";
  import IconButton from "./sleek/IconButton.svelte";
  import DocLink from "./sleek/DocLink.svelte";
  import { setBusy as setRestartBusy, clearBusy as clearRestartBusy } from "../lib/auto-restart";
  import { menu } from "../lib/menu";
  import { onMount, onDestroy, untrack } from "svelte";
  import ChatProjectHeader from "./ChatProjectHeader.svelte";
  import CheckoutLine from "./CheckoutLine.svelte";
  import ProjectChooser from "./ProjectChooser.svelte";
  import NoProjectPrompt from "./NoProjectPrompt.svelte";
  import { chatsChanged, isScratchRoot, lastChatFor, projectName, setLastChatFor } from "../lib/projects";
  import ChatMessage from "./ChatMessage.svelte";
  import ChatInput from "./ChatInput.svelte";
  import QuoteSelection from "./QuoteSelection.svelte";
  import ComputePicker from "./ComputePicker.svelte";
  import PremiumModelHint from "./PremiumModelHint.svelte";
  import { computeChoice, freeReplyUsage } from "../lib/compute-choice";
  import { get } from "svelte/store";
  import JumpToLatest from "./JumpToLatest.svelte";
  import CompactionNote from "./CompactionNote.svelte";
  import ContextMeter from "./ContextMeter.svelte";
  import { createFollower, type FollowState } from "../lib/follow-bottom";
  import { recordHandoff } from "../lib/workstream";
  import { applyCompaction, compactPaidTokensSetting, contextTokens, estimateTokens, historyForModel, isCompactCommand, isPaidChoice, PRE_SEND_SHARE } from "../lib/compaction";
  import { streamPortalChat, streamIdeChat, setIdeChatTurnMode, ideCompact, ideSendToolApproval, agentGitHubToken, portalCreateConversation, getModelPullProgress, isRemoteMode, backendReady } from "../lib/api";
  import type { StreamProgress, ModelPullProgress, IdeStreamEvent } from "../lib/api";
  import { applyAgentEvent, markApproval } from "../lib/agent-events";
  import { turnMs } from "../lib/reply-work";
  import { expandMentions, mentionSuggestions } from "../lib/mentions";
  import { autoApplySetting } from "../lib/project-mode";
  import PermissionModePicker from "./PermissionModePicker.svelte";
  import HelpersPicker from "./HelpersPicker.svelte";
  import TentacleTree from "./TentacleTree.svelte";
  import BackgroundTasks from "./BackgroundTasks.svelte";
  import { applyTasksEvent, emptyTasks, parseTasks, type BackgroundTask, type TaskList } from "../lib/background-tasks";
  import { effectiveHelpers, type ChatHelpers } from "../lib/helpers";
  import { applyTentacleEvent, emptyTentacles, isActive as helperActive, type TentacleState } from "../lib/tentacles";
  import { listTasks, stopTask, taskDetail, tentacleCancel, tentacleMerge, type SessionEvent } from "../lib/api";
  import { followSession, getSession, sessionApprove, sessionCancel, syncCodeChat } from "../lib/api";
  import { backfillCodeChats, CodeChatMirror, mergeEntries } from "../lib/code-chat-mirror";
  import PlanApproval from "./PlanApproval.svelte";
  import { chatMode, modeOption, PLAN_APPROVED_MESSAGE, type EngineMode } from "../lib/permission-modes";
  import { fsFind, portalCodeLease } from "../lib/api";
  import CodeCloudAsk from "./CodeCloudAsk.svelte";
  import { awayTracker, dismissHandback, dismissedEpoch, latestHandback, leaseBeforeTurn, type CloudHandback } from "../lib/code-cloud";
  import {
    createConversation,
    addMessage,
    saveConversation,
    loadConversation as loadConversationFromDb,
    listConversationsBySource,
    isDeletedConversation,
  } from "../lib/chat-store";
  import type { Conversation, ReplyUsage, ToolEvent } from "../lib/types";
  import InterruptedReply from "./InterruptedReply.svelte";
  import { CHAT_PULLED_EVENT, refreshChat } from "../lib/chat-cloud-app";
  import { CONTINUE_MESSAGE, createAutosaver, interruptedReply, settleInterrupted, snapshotWithPartial, urgentEvent, type Autosaver } from "../lib/turn-autosave";

  interface FileContext {
    path: string;
    content: string;
    language: string;
    selection?: { text: string; startLine: number; endLine: number };
  }
  interface Props {
    /** The open project: the panel runs the agent (with file and shell tools) against it. */
    projectRoot?: string | null;
    onApplyCode?: (code: string, language: string) => void;
    getFileContext?: () => FileContext | null;
    /** The agent wrote files (or ran a command that may have): reload open buffers and the tree. */
    onFilesChanged?: () => void;
    onOpenPath?: (path: string) => void;
    onPreview?: (path: string) => void;
    /** The panel is the whole view (no editor showing): the conversation is centred at reading width. */
    wide?: boolean;
    /** Bump to reload the project header's git state. */
    gitRefreshKey?: number;
    /** No project: open this recent one (the chat is linked to it). */
    onPickProject?: (root: string) => void;
    onNewProject?: () => void;
    onOpenFolder?: () => void;
    onClone?: () => void;
    /** A new session that runs in the cloud (a GitHub repository, no Mac). */
    onCloud?: () => void;
    /** No project: create a fresh scratch folder and open it (the chat moves to it). */
    onScratch?: () => void;
    /** Start now, no project: the first message makes the chat's scratch folder (its path, or null). */
    onStartScratch?: () => Promise<string | null>;
    /** Choose project on a chat in a scratch folder (moves the folder). */
    onMoveScratch?: (root: string) => void;
    /** Settings → Integrations (GitHub). */
    onConnectGitHub?: () => void;
    /** Show uncommitted changes (Source Control). */
    onReviewChanges?: () => void;
    /** The files and editor beside the chat: shown or not, and the toggle. */
    workspaceOpen?: boolean;
    onToggleWorkspace?: () => void;
    /** The chat showing changed (the sidebar highlights it). */
    onConversationChange?: (id: string) => void;
  }
  let {
    projectRoot = null, onApplyCode, getFileContext, onFilesChanged, onOpenPath, onPreview, wide = false, gitRefreshKey = 0,
    onPickProject, onNewProject, onOpenFolder, onClone, onCloud, onScratch, onStartScratch, onMoveScratch, onConnectGitHub, onReviewChanges, workspaceOpen = false, onToggleWorkspace, onConversationChange,
  }: Props = $props();

  let streamingToolEvents: ToolEvent[] = $state([]);
  /** Where a message goes: the local agent, or a background job on the network. */
  let streamingTurnId: string | undefined = $state(undefined);
  let streamingUsage: ReplyUsage | undefined = $state(undefined);
  let streamingChanged: string[] = $state([]);
  /** The streaming turn's latest prompt size and the tokens its in-turn compaction saved. */
  let streamingContext: number | undefined = $state(undefined);
  let streamingCompacted = 0;
  /** This reply's cost notes (re-reads skipped, waste, a cheaper model): live, then the reply's notice. */
  let streamingCostNotes: string[] = $state([]);

  /** A new coding chat in `root` (none: it waits for a project). */
  function freshConversation(root: string | null): Conversation {
    const c = createConversation("editor");
    if (root) c.projectRoot = root;
    return c;
  }
  let conversation: Conversation = $state(freshConversation(untrack(() => projectRoot)));
  /**
   * A plain New chat waits for its project (ProjectChooser): until one is picked the chat has none,
   * whatever is open in the workspace, and can't send or run tools.
   */
  let choosing = $state(false);
  /** The first message of a chat with no project is making its scratch folder. */
  let startingScratch = $state(false);
  /** The project this chat works in: the open one, unless the chat is still choosing. */
  const chatRoot = $derived(choosing ? null : projectRoot);
  /** Each load that replaces the conversation takes a number; a slower, older one is dropped. */
  let loadSeq = 0;
  $effect(() => {
    onConversationChange?.(conversation.id);
  });
  /** This chat's permission mode (kept with the chat; new chats start in Settings' default). */
  const mode = $derived<EngineMode>(chatMode(conversation.permissionMode, autoApplySetting(conversation.projectRoot ?? chatRoot)));
  function setMode(m: EngineMode) {
    conversation.permissionMode = m;
    conversation = conversation;
    // A turn running now follows the new mode from its next call (and a waiting card it now allows clears).
    if (streamingTurnId) void setIdeChatTurnMode(streamingTurnId, m);
    if (conversation.messages.length > 0) {
      void persist();
      void mirror.sync(conversation, { mode: m });
    }
  }

  /**
   * This chat's helpers (docs/tentacles.md): its own choice, else Settings' default (on when the
   * lead is your frontier key). The tree shows the helpers this chat's lead started.
   */
  const helpers = $derived(effectiveHelpers(conversation.helpers, $computeChoice));
  function setHelpers(patch: ChatHelpers) {
    conversation.helpers = { ...(conversation.helpers ?? {}), ...patch };
    conversation = conversation;
    if (conversation.messages.length > 0) void persist();
  }
  let helperTree = $state<TentacleState>(emptyTentacles());
  let helperTreeFor = "";
  $effect(() => {
    if (conversation.id !== helperTreeFor) {
      helperTreeFor = conversation.id;
      helperTree = emptyTentacles();
      taskList = emptyTasks();
      void refreshTasks();
    }
  });
  /** The chat's background tasks (the "N running tasks" link): its stream's `tasks` events. */
  let taskList = $state<TaskList>(emptyTasks());
  async function refreshTasks() {
    const id = conversation.id;
    try {
      const r = await listTasks(id);
      if (conversation.id === id) taskList = parseTasks(r.tasks, r.now);
    } catch {
      // an older provider, or nothing ran here yet: keep what the stream said
    }
  }
  async function stopBackgroundTask(t: BackgroundTask) {
    // A web call can't stop alone: it stops the reply, like the Stop button.
    if (t.stop === "turn") return stop();
    try {
      await stopTask(conversation.id, t.id);
    } catch {
      // the next tasks event corrects the list
    }
    await refreshTasks();
  }
  async function taskTranscript(t: BackgroundTask) {
    return (await taskDetail(conversation.id, t.id)).log;
  }
  function onHelperEvent(event: IdeStreamEvent) {
    const e = event as unknown as SessionEvent;
    if (typeof e.type !== "string" || !e.type.startsWith("tentacle_")) return;
    helperTree = applyTentacleEvent(helperTree, e);
    const merge = (e.tentacle as { merge?: { state?: string } } | undefined)?.merge?.state;
    if (merge === "applied") onFilesChanged?.();
  }
  async function helperAct(fn: () => Promise<unknown>) {
    try {
      await fn();
      onFilesChanged?.();
    } catch {
      // the tree keeps its state; the next event corrects it
    }
  }

  /** Save the chat and remember it as its project's last one. */
  async function persist() {
    // Deleted from the sidebar while open: stays deleted (New chat follows).
    if (isDeletedConversation(conversation.id)) return;
    await saveConversation(conversation);
    localStorage.setItem("edgecoder-last-editor-id", conversation.id);
    if (conversation.projectRoot) setLastChatFor(conversation.projectRoot, conversation.id);
    chatsChanged();
  }

  // Saves while a reply streams (turn-autosave.ts): the reply so far is kept as an in-progress
  // message, so an update restart or crash mid-turn loses a couple of seconds at most.
  let turnMessageId = "";
  let turnStartedAt = 0;
  let autosave: Autosaver | null = null;
  function startAutosave() {
    turnMessageId = crypto.randomUUID();
    turnStartedAt = Date.now();
    const chatId = conversation.id;
    const msgId = turnMessageId;
    autosave = createAutosaver(
      () => (conversation.id === chatId && turnMessageId === msgId
        ? snapshotWithPartial(conversation, { id: msgId, startedAt: turnStartedAt, text: streamingContent, toolEvents: streamingToolEvents, turnId: streamingTurnId, changedFiles: streamingChanged, usage: streamingUsage })
        : null),
      async (c) => {
        if (isDeletedConversation(c.id)) return;
        await saveConversation(c);
        localStorage.setItem("edgecoder-last-editor-id", c.id);
        if (c.projectRoot) setLastChatFor(c.projectRoot, c.id);
      },
    );
    // Your message is saved before anything streams; the sidebar shows the chat at once.
    void autosave.flush().then(() => chatsChanged());
  }
  async function stopAutosave() {
    const a = autosave;
    autosave = null;
    await a?.stop();
  }

  // The open project changed: the chat follows it. An empty chat moves to the new project; one
  // with messages stays with its own and the project's last chat (or a new one) opens instead.
  let seenRoot: string | null | undefined = undefined;
  $effect(() => {
    const root = projectRoot;
    if (root === seenRoot) return;
    seenRoot = root;
    untrack(() => void followProject(root));
  });

  async function followProject(root: string | null) {
    if ((conversation.projectRoot ?? null) === root) return;
    if (conversation.messages.length === 0 && !isStreaming) {
      // A chat choosing its project stays unset if the project closes.
      if (choosing && !root) return;
      choosing = false;
      if (root) conversation.projectRoot = root;
      else delete conversation.projectRoot;
      conversation = conversation;
      return;
    }
    // A chat with no project yet is linked to the one just opened (the user picked it for it).
    if (!conversation.projectRoot && root) {
      conversation.projectRoot = root;
      conversation = conversation;
      await persist();
      return;
    }
    const seq = ++loadSeq;
    const id = root ? lastChatFor(root) : null;
    const loaded = id ? await loadConversationFromDb(id) : undefined;
    if (seq !== loadSeq) return;
    if (isStreaming && abortController) abortController.abort();
    conversation = loaded && (loaded.projectRoot ?? null) === root ? loaded : freshConversation(root);
    choosing = false;
    streamingContent = "";
  }
  let streamingContent = $state("");
  let isStreaming = $state(false);
  /** A new chat with no project can be typed into at once (its scratch folder is made on send). */
  const startsNow = $derived(!chatRoot && conversation.messages.length === 0 && !isStreaming && !!onStartScratch);
  /** The empty chat's folder chip can change its project; after the first message it's fixed. */
  const canChoose = $derived(conversation.messages.length === 0 && !isStreaming);
  /** The reply that was cut off mid-turn when this chat was last open (none while one streams). */
  const interrupted = $derived(isStreaming ? null : interruptedReply(conversation));
  function continueInterrupted() {
    void sendMessage(CONTINUE_MESSAGE);
  }

  // The chat's mirror on the provider (code-chat-mirror.ts): your phone reads and continues it, and
  // a turn it starts shows here like this app's own (Stop and approvals go to the mirror).
  let remoteTurn = $state(false);
  const mirror = new CodeChatMirror(
    {
      // A chat deleted while open isn't synced again (its mirror was forgotten with it).
      sync: (body) => (isDeletedConversation(body.chatId) ? Promise.reject(new Error("chat deleted")) : syncCodeChat(body)),
      snapshot: getSession,
      follow: followSession,
    },
    {
      ownTurn: () => isStreaming && !remoteTurn,
      onEntries: (entries) => {
        const added = mergeEntries(conversation, entries);
        if (!added) return;
        conversation = conversation;
        void persist();
        scrollToBottom();
        if (conversation.messages.slice(-added).some((m) => m.changedFiles?.length)) onFilesChanged?.();
      },
      onRemoteTurn: (turn) => {
        if (turn) {
          // A turn started elsewhere (the phone, the web): read it from its start too.
          if (!remoteTurn) follower.replyStarted();
          remoteTurn = isStreaming = true;
          streamingContent = turn.text;
          streamingToolEvents = turn.toolEvents;
          scrollToBottom();
        } else if (remoteTurn) {
          remoteTurn = isStreaming = false;
          streamingContent = "";
          streamingToolEvents = [];
        }
      },
    },
  );
  $effect(() => {
    const convo = conversation;
    const open = convo.messages.length > 0 && !!convo.projectRoot;
    untrack(() => {
      if (usePortalChat) return;
      if (!open) {
        if (mirror.chatId && mirror.chatId !== convo.id) mirror.detach();
      } else if (mirror.chatId !== convo.id) void mirror.sync(convo, { mode, model: get(computeChoice) });
    });
  });
  /** The last reply is a plan waiting for approval (the chat is still in Plan mode). */
  const pendingPlan = $derived(!isStreaming && mode === "plan" && conversation.messages.at(-1)?.role === "assistant" && conversation.messages.at(-1)?.plan === true);
  function approvePlan(next: EngineMode) {
    setMode(next);
    void sendMessage(PLAN_APPROVED_MESSAGE);
  }
  const restartKey = `editor-chat:${Math.random().toString(36).slice(2)}`;
  $effect(() => {
    setRestartBusy(restartKey, isStreaming && "streaming");
    return () => clearRestartBusy(restartKey);
  });
  // Helpers may still work (or wait on a merge) after the lead's turn ended: a restart would drop them.
  $effect(() => {
    const working = helperTree.items.some((t) => helperActive(t) || t.merge?.state === "awaiting_approval");
    setRestartBusy(`${restartKey}:helpers`, working && "helpers");
    return () => clearRestartBusy(`${restartKey}:helpers`);
  });
  let streamProgress: StreamProgress | undefined = $state(undefined);
  let abortController: AbortController | null = $state(null);
  let scrollContainer: HTMLDivElement | undefined = $state(undefined);
  let chatInput: ChatInput | undefined = $state(undefined);
  // Scroll (follow-bottom.ts): a chat opens at its latest messages; a streaming reply is followed
  // only while the reader is at the bottom; "Jump to latest" shows when they scrolled up.
  let follow = $state<FollowState>({ atBottom: true, unseen: false });
  const follower = createFollower((s) => (follow = s));
  let followFor = "";
  $effect(() => {
    const id = conversation.id;
    if (id === followFor) return;
    followFor = id;
    untrack(() => follower.reset());
  });
  /** Compaction (compaction.ts): running now, and what the last manual one said when it had nothing to do. */
  let compacting = $state(false);
  let compactNote = $state<string | null>(null);
  const contextSize = $derived(isStreaming && streamingContext ? streamingContext : contextTokens(conversation));

  let recentConversations: Conversation[] = $state([]);
  let showPicker = $state(false);
  let pickerTrigger: HTMLButtonElement | undefined = $state();

  /** Whether to stream via the portal API when no local agent is available */
  let usePortalChat = $state(false);

  /** Active model download progress */
  let pullProgress: ModelPullProgress | null = $state(null);
  let pullPollTimer: ReturnType<typeof setInterval> | undefined;

  onMount(async () => {
    // Detect if we need to use portal chat (no local agent)
    await backendReady;
    if (isRemoteMode()) {
      usePortalChat = true;
    }

    // Reopen the last coding chat: the open project's, else the last one at all.
    const seq = ++loadSeq;
    const lastId = (projectRoot ? lastChatFor(projectRoot) : null) ?? localStorage.getItem("edgecoder-last-editor-id");
    const loaded = lastId ? await loadConversationFromDb(lastId) : undefined;
    if (seq === loadSeq && loaded && conversation.messages.length === 0) {
      // With a project open, only one of its own chats reopens (not another project's, nor one without a project).
      if (!projectRoot || loaded.projectRoot === projectRoot) conversation = loaded;
    }
    await refreshConversationList();
    // Earlier Code chats reach your phone without being opened (code-chat-mirror.ts).
    if (!usePortalChat) void listConversationsBySource("editor").then((all) => backfillCodeChats(all, syncCodeChat)).catch(() => {});

    // Hand the agent's GitHub connection to the IDE server early (sessions and bots use it too).
    void agentGitHubToken().catch(() => {});

    // Poll for model download progress
    pullPollTimer = setInterval(async () => {
      pullProgress = await getModelPullProgress();
    }, 3000);
  });

  // Your account's copy (chat-cloud.ts): a chat that opens is brought up to date, and a newer
  // copy pulled meanwhile replaces this one while no reply streams.
  let refreshedFor = "";
  $effect(() => {
    const id = conversation.id;
    if (id === refreshedFor) return;
    refreshedFor = id;
    if (untrack(() => conversation.messages.length) > 0) void refreshChat(id);
  });
  function onChatPulled(e: Event) {
    const c = (e as CustomEvent<Conversation>).detail;
    if (c?.id === conversation.id && !isStreaming) conversation = c;
  }
  onMount(() => {
    window.addEventListener(CHAT_PULLED_EVENT, onChatPulled);
    return () => window.removeEventListener(CHAT_PULLED_EVENT, onChatPulled);
  });

  // Cloud workspaces (code-cloud.ts): the hand-back offered above the composer, and the away check before a turn.
  let leaseGating = false;
  let cloudProblem = $state<string | null>(null);
  let gateHandback = $state<CloudHandback | null>(null);
  let cloudDismissed = $state<number | null>(null);
  const cloudHandback = $derived.by(() => {
    const dismissed = cloudDismissed ?? dismissedEpoch(conversation.id);
    const fromChat = latestHandback(conversation.messages, dismissed);
    if (fromChat) return fromChat;
    return gateHandback && gateHandback.epoch !== dismissed ? gateHandback : null;
  });
  const awayTimer = setInterval(() => awayTracker.tick(typeof navigator === "undefined" || navigator.onLine !== false), 30_000);

  // Save current conversation when component unmounts (tab switch)
  onDestroy(() => {
    clearInterval(awayTimer);
    mirror.detach();
    if (pullPollTimer) clearInterval(pullPollTimer);
    if (conversation.messages.length > 0) void persist();
  });

  /** The picker lists this project's chats (or, with none open, the ones without a project). */
  async function refreshConversationList() {
    const all = await listConversationsBySource("editor");
    recentConversations = all.filter((c) => (c.projectRoot ?? null) === (chatRoot ?? null));
  }

  function scrollToBottom() {
    follower.contentChanged();
  }

  /**
   * Summarize the older messages and keep the summary with the chat (POST /v1/ide/compact).
   * `force`: now (`/compact`, the context meter); otherwise only a paid model's chat past its budget.
   */
  async function compactNow(force: boolean): Promise<boolean> {
    if (usePortalChat || !chatRoot || compacting) return false;
    const sent = historyForModel(conversation);
    const choice = get(computeChoice);
    if (!force && (!isPaidChoice(choice) || estimateTokens(sent.messages) <= compactPaidTokensSetting() * PRE_SEND_SHARE)) return false;
    compacting = true;
    compactNote = null;
    try {
      const r = await ideCompact(sent.messages, choice, force);
      if (applyCompaction(conversation, r, sent, force)) {
        conversation = conversation;
        if (conversation.messages.length > 0) await persist();
        return true;
      }
      if (force) compactNote = "Nothing to compact yet";
    } catch (err) {
      if (force) compactNote = `Couldn't compact: ${(err as Error).message}`;
    } finally {
      compacting = false;
    }
    if (compactNote) setTimeout(() => (compactNote = null), 4000);
    return false;
  }

  /** "Compact conversation" (the context meter, the chat menu) and `/compact`. */
  export function compactConversation() {
    if (!isStreaming) void compactNow(true);
  }

  /**
   * Ensure the conversation has a portal-side conversation ID.
   * Creates one on the portal server if needed.
   */
  async function ensurePortalConversation(): Promise<string> {
    if (conversation.portalConversationId) {
      return conversation.portalConversationId;
    }
    const portalId = await portalCreateConversation(conversation.title || "Editor chat");
    conversation.portalConversationId = portalId;
    conversation = conversation;
    await saveConversation(conversation);
    return portalId;
  }

  /** `choice`: this turn only on that compute (the failure card's "Try with <fallback>"); the chat keeps its own. */
  export async function sendMessage(typed: string, attachments: AttachmentPayload[] = [], choice?: string) {
    const turnChoice = choice ?? get(computeChoice);
    // The conversation keeps the typed text and the attached names; the files go with this request only.
    const text = [typed, attachmentLabel(attachments)].filter(Boolean).join("\n\n");
    // Without the agent (portal / plain chat) text files go inline and images/PDFs as a note.
    const inlineText = attachments.length ? [text, attachmentsText(attachments, NO_VISION)].filter(Boolean).join("\n\n") : text;
    if (isStreaming) return;
    // Coding chats belong to a project. A new chat with none chosen starts now in a scratch folder of
    // its own (it can move to a real folder later: Choose project).
    let root = chatRoot;
    if (!root && conversation.messages.length === 0 && onStartScratch) {
      if (startingScratch) return;
      startingScratch = true;
      try {
        root = await onStartScratch();
      } finally {
        startingScratch = false;
      }
      if (!root) return;
      choosing = false;
    }
    if (!root) return;
    if (!conversation.projectRoot) conversation.projectRoot = root;
    // Back after being away: this chat may have continued in the cloud. Take its lease first, so the
    // cloud and this Mac never run it at once (code-cloud.ts; a portal that can't be reached never blocks).
    if (!usePortalChat) {
      if (leaseGating) return;
      leaseGating = true;
      cloudProblem = null;
      try {
        const gate = await leaseBeforeTurn(conversation.id, awayTracker, portalCodeLease);
        if (!gate.ok) {
          cloudProblem = gate.message;
          return;
        }
        if (gate.handback) gateHandback = gate.handback;
      } finally {
        leaseGating = false;
      }
      if (isStreaming) return;
    }

    const titled = conversation.title !== "New chat";
    // A reply cut off earlier keeps what it had, marked interrupted.
    settleInterrupted(conversation);
    addMessage(conversation, "user", text);
    if (!titled) conversation.title = text.slice(0, 60) + (text.length > 60 ? "..." : "");
    conversation = conversation;
    // Your own message: show it, then the reply from its start (followed only while that shows).
    follower.reset();
    follower.replyStarted();

    isStreaming = true;
    streamingContent = "";
    streamProgress = undefined;
    abortController = new AbortController();
    const sentMode: EngineMode = mode;
    if (!conversation.permissionMode) conversation.permissionMode = sentMode;
    startAutosave();

    try {
      if (usePortalChat) {
        // Stream through portal API (no local agent available)
        const portalConvId = await ensurePortalConversation();
        await streamPortalChat(
          portalConvId,
          inlineText,
          (chunk) => {
            streamingContent += chunk;
            autosave?.touch();
            scrollToBottom();
          },
          abortController.signal,
          (progress) => {
            streamProgress = progress;
          },
          undefined,
          (chars) => (streamingContent = streamingContent.slice(0, Math.max(0, streamingContent.length - chars))),
        );
      } else {
        // Agent mode: tools for reading, editing and searching the project and running commands.
        const ctx = getFileContext?.();
        const attached = await expandMentions(text);
        // A paid model's long chat is summarized first, so this and later turns send less.
        await compactNow(false);
        // The kept summary goes in place of the messages it covers (compaction.ts).
        const apiMessages: Array<{ role: string; content: string }> = historyForModel(conversation).messages;
        const preface = [ctx ? editorContextNote(ctx) : "", attached].filter(Boolean).join("\n\n");
        if (preface) apiMessages[apiMessages.length - 1] = { role: "user", content: `${preface}\n\n${text}` };
        streamingToolEvents = [];
        streamingTurnId = undefined;
        streamingUsage = undefined;
        streamingChanged = [];
        streamingContext = undefined;
        streamingCompacted = 0;
        streamingCostNotes = [];
        // The mirror has the message first, so your phone sees this turn live (a slow provider doesn't hold it up).
        await Promise.race([mirror.sync(conversation, { mode: sentMode, model: turnChoice }), new Promise((r) => setTimeout(r, 3000))]);
        await streamIdeChat(
          apiMessages,
          root,
          (event: IdeStreamEvent) => {
            onHelperEvent(event);
            if ((event as { type: string }).type === "tasks") taskList = applyTasksEvent(taskList, event as { type: string });
            const { turn, filesChanged } = applyAgentEvent(
              { text: streamingContent, toolEvents: streamingToolEvents, turnId: streamingTurnId, changedFiles: streamingChanged, usage: streamingUsage, costNotes: streamingCostNotes },
              event,
            );
            if (turn.text !== streamingContent) streamingContent = turn.text;
            if (turn.toolEvents !== streamingToolEvents) streamingToolEvents = turn.toolEvents;
            streamingTurnId = turn.turnId;
            streamingUsage = turn.usage;
            if (turn.changedFiles && turn.changedFiles !== streamingChanged) streamingChanged = turn.changedFiles;
            if (turn.contextTokens) streamingContext = turn.contextTokens;
            if (turn.compactedTokens) streamingCompacted = turn.compactedTokens;
            if (turn.costNotes && turn.costNotes !== streamingCostNotes) streamingCostNotes = turn.costNotes;
            if (filesChanged) onFilesChanged?.();
            if (event.type !== "status" && event.type !== "done") {
              autosave?.touch(urgentEvent(event.type));
              scrollToBottom();
            }
          },
          abortController.signal,
          turnChoice,
          // Read at send time: connecting GitHub after this panel opened must count.
          await agentGitHubToken().catch(() => null),
          sentMode,
          "code",
          attachments,
          false,
          { sessionId: conversation.id, ...helpers },
          conversation.id,
          chatSpend(conversation.title),
        );
      }
      await stopAutosave();
      void refreshTasks();
      finishTurn(streamingContent, !usePortalChat && sentMode === "plan");
      await persist();
      await refreshConversationList();
      // The reply as this app has it, then anything your phone sent meanwhile.
      if (!usePortalChat) void mirror.sync(conversation).then(() => mirror.refresh());
    } catch (err) {
      await stopAutosave();
      if ((err as Error).name === "AbortError") {
        // Stopped: keep what arrived so far.
        if (streamingContent || streamingToolEvents.length > 0) {
          finishTurn(`${streamingContent}\n\n_(stopped)_`);
          await persist();
        }
      } else {
        // In place of the reply saved so far (same id), so it isn't left "in progress".
        addMessage(conversation, "assistant", `Error: ${(err as Error).message}`).id = turnMessageId || crypto.randomUUID();
        conversation = conversation;
        if (conversation.messages.length > 0) await persist();
      }
    } finally {
      turnMessageId = "";
      streamingContent = "";
      streamingToolEvents = [];
      isStreaming = false;
      streamProgress = undefined;
      abortController = null;
    }
  }

  /**
   * The chosen model couldn't run (no key here, no machine serves it): switch this chat to Auto and
   * send the last message again, in place of the failed reply.
   */
  function useAutoAndResend() {
    if (isStreaming) return;
    computeChoice.set("auto");
    const msgs = conversation.messages;
    const lastUser = msgs.findLastIndex((m) => m.role === "user");
    if (lastUser < 0) return;
    const text = msgs[lastUser].content;
    conversation.messages = msgs.slice(0, lastUser);
    conversation = conversation;
    void sendMessage(text);
  }

  /**
   * No capacity for the chat's network model: send the last message again on the default cloud
   * model, for this turn only (the chat's own choice stays). The reply's footer says what ran.
   */
  function tryFallbackAndResend(choice: string) {
    if (isStreaming) return;
    const msgs = conversation.messages;
    const lastUser = msgs.findLastIndex((m) => m.role === "user");
    if (lastUser < 0) return;
    const text = msgs[lastUser].content;
    conversation.messages = msgs.slice(0, lastUser);
    conversation = conversation;
    void sendMessage(text, [], choice);
  }

  function finishTurn(content: string, plan = false) {
    const msg = addMessage(conversation, "assistant", content);
    // Where this chat left off, for the project's other chats (and this one's next session; workstream.ts).
    recordHandoff(conversation, content);
    // The reply keeps the id it was autosaved under: the saved in-progress copy is replaced.
    if (turnMessageId) msg.id = turnMessageId;
    const last = conversation.messages[conversation.messages.length - 1];
    if (last && plan && content.trim()) last.plan = true;
    // The mirror already has this turn's reply (by its turn id).
    if (last && streamingTurnId) last.turnId = streamingTurnId;
    if (last && streamingToolEvents.length > 0) last.toolEvents = [...streamingToolEvents];
    const usage = streamingUsage ?? freeReplyUsage(get(computeChoice));
    if (last && usage) last.usage = usage;
    if (last && streamingTurnId && streamingChanged.length > 0) {
      last.turnId = streamingTurnId;
      last.changedFiles = [...streamingChanged];
    }
    // The context meter: what the turn's last call sent, plus this reply.
    if (streamingContext) conversation.contextTokens = streamingContext + Math.ceil(content.length / 3);
    // Older messages were compacted inside this turn (they're sent whole again next time).
    if (last && streamingCompacted > 0) last.notice = `Earlier messages summarized for this reply to save tokens · ~${streamingCompacted.toLocaleString("en-US")} tokens saved`;
    if (last && streamingCostNotes.length) last.notice = [last.notice, ...streamingCostNotes].filter(Boolean).join("\n");
    streamingCostNotes = [];
    streamingContext = undefined;
    streamingCompacted = 0;
    conversation = conversation;
  }

  /** What the user is looking at, sent with their message: the open file and any selection. */
  function editorContextNote(ctx: FileContext): string {
    if (ctx.selection) {
      return `[Editor: ${ctx.path}, lines ${ctx.selection.startLine}-${ctx.selection.endLine} selected]\n\`\`\`${ctx.language}\n${ctx.selection.text}\n\`\`\``;
    }
    return `[Editor: the user has ${ctx.path} open. Read it with read_file if you need its contents.]`;
  }

  export function stop() {
    if (remoteTurn && mirror.sessionId) void sessionCancel(mirror.sessionId).catch(() => {});
    else abortController?.abort();
  }

  function handleToolApproval(id: string, approved: boolean, always = false, forRun = false, session = false) {
    if (remoteTurn && mirror.sessionId) void sessionApprove(mirror.sessionId, id, approved, always, forRun, session).catch(() => {});
    else void ideSendToolApproval(id, approved, always, undefined, forRun, session);
    streamingToolEvents = markApproval(streamingToolEvents, id, approved);
    autosave?.touch(true);
  }

  /**
   * A cost check's answer (CostCheckCard): Keep going, Switch (the reply carries on with the cheaper
   * model, and the picker moves to it for the next messages) or Stop.
   */
  function handleCostChoice(id: string, choice: "continue" | "switch" | "stop", suggest?: { id: string; name: string }) {
    void ideSendToolApproval(id, choice !== "stop", false, choice);
    streamingToolEvents = markApproval(streamingToolEvents, id, choice !== "stop");
    if (choice === "switch" && suggest) computeChoice.set(suggest.id);
  }

  /** A new chat: in the open project, or (`choose`) with the project chooser unset. */
  export async function newChat(choose = false) {
    ++loadSeq;
    if (isStreaming && abortController) abortController.abort();
    if (conversation.messages.length > 0) await persist();
    choosing = choose;
    conversation = freshConversation(choose ? null : projectRoot);
    streamingContent = "";
    isStreaming = false;
    abortController = null;
    showPicker = false;
  }

  /** Open a saved coding chat (the caller has opened its project first). */
  export async function openChat(id: string) {
    const seq = ++loadSeq;
    if (isStreaming && abortController) abortController.abort();
    if (conversation.messages.length > 0) await persist();
    const loaded = await loadConversationFromDb(id);
    if (seq !== loadSeq || !loaded) return;
    choosing = false;
    conversation = loaded;
    streamingContent = "";
    isStreaming = false;
    abortController = null;
    showPicker = false;
    if (loaded.projectRoot) setLastChatFor(loaded.projectRoot, loaded.id);
  }

  /**
   * A project was opened for this chat (the chooser, Open folder, a scratch folder): an empty chat
   * takes it, even when it's the project already open.
   */
  export function projectChosen(root: string) {
    if (!canChoose) return;
    choosing = false;
    if (conversation.projectRoot !== root) {
      conversation.projectRoot = root;
      conversation = conversation;
    }
  }

  /** The chooser picked a recent project. */
  function pickProject(root: string) {
    if (root === projectRoot) projectChosen(root);
    else onPickProject?.(root);
  }

  async function switchConversation(id: string) {
    await openChat(id);
  }

  /** Add a note from the app (what a new project or clone did) as an assistant message. */
  export async function addNote(text: string) {
    addMessage(conversation, "assistant", text);
    conversation = conversation;
    await persist();
  }

  export function getConversationId(): string {
    return conversation.id;
  }

  function handleSend(text: string, attachments?: AttachmentPayload[]) {
    if (isCompactCommand(text) && !attachments?.length) {
      compactConversation();
      return;
    }
    sendMessage(text, attachments);
  }

  function formatTime(ts: number): string {
    const diff = Date.now() - ts;
    const mins = Math.floor(diff / 60000);
    if (mins < 1) return "Just now";
    if (mins < 60) return `${mins}m ago`;
    const hours = Math.floor(mins / 60);
    if (hours < 24) return `${hours}h ago`;
    const days = Math.floor(hours / 24);
    if (days === 1) return "Yesterday";
    if (days < 7) return `${days}d ago`;
    return new Date(ts).toLocaleDateString();
  }
</script>

<div class="editor-chat-panel" class:wide>
  <div class="panel-header">
    <button
      bind:this={pickerTrigger}
      class="conversation-selector"
      aria-haspopup="menu"
      aria-expanded={showPicker}
      title="Chats in this project"
      onclick={() => { showPicker = !showPicker; if (showPicker) void refreshConversationList(); }}
    >
      <span class="convo-lines">
        <span class="convo-title-text">{conversation.title}</span>
      </span>
      <ChevronDown size={12} />
    </button>
    <span class="header-actions">
      {#if chatRoot && onToggleWorkspace}
        <IconButton variant="raised" aria-pressed={workspaceOpen} onclick={onToggleWorkspace} tip={workspaceOpen ? "Hide files and editor" : "Show files and editor"} label="Files and editor">
          <PanelRight size={16} />
        </IconButton>
      {/if}
      <IconButton variant="raised" onclick={() => void newChat()} disabled={!projectRoot} tip={projectRoot ? "New chat in this project" : "Pick a project first"} label="New coding chat">
        <Plus size={16} />
      </IconButton>
    </span>
  </div>
  {#if chatRoot}
    {#if canChoose}
      <ChatProjectHeader projectRoot={chatRoot} refreshKey={gitRefreshKey} onChanged={onFilesChanged} {onReviewChanges} {onConnectGitHub}>
        {#snippet chooser()}{@render projectChip()}{/snippet}
      </ChatProjectHeader>
    {:else}
      <ChatProjectHeader projectRoot={chatRoot} refreshKey={gitRefreshKey} onChanged={onFilesChanged} {onReviewChanges} {onConnectGitHub} onMoveScratch={onMoveScratch && isScratchRoot(chatRoot) ? () => onMoveScratch?.(chatRoot!) : undefined} />
    {/if}
    <CheckoutLine projectRoot={chatRoot} chatId={conversation.id} refreshKey={gitRefreshKey + (isStreaming ? 0 : 1)} busy={isStreaming} onChanged={onFilesChanged} />
  {:else if choosing}
    <div class="choose-row" role="group" aria-label="Project">{@render projectChip()}</div>
  {/if}

  {#snippet projectChip()}
    <ProjectChooser root={chatRoot} onPick={pickProject} {onScratch} {onOpenFolder} {onClone} {onCloud} />
  {/snippet}

  {#if showPicker}
    <!-- The same keyboard menu as the conversation list (#161): arrows, Home/End, Escape, click away. -->
    <div
      class="conversation-picker"
      role="menu"
      aria-label="Chats in this project"
      tabindex="-1"
      use:menu={{ trigger: pickerTrigger, onClose: (returnFocus) => { showPicker = false; if (returnFocus) pickerTrigger?.focus(); } }}
    >
      {#each recentConversations.slice(0, 10) as convo (convo.id)}
        <button
          class="picker-item"
          class:active={convo.id === conversation.id}
          role="menuitem"
          aria-current={convo.id === conversation.id ? "true" : undefined}
          onclick={() => switchConversation(convo.id)}
        >
          <span class="picker-title">{convo.title}</span>
          <span class="picker-time">{formatTime(convo.updatedAt)}</span>
        </button>
      {:else}
        <div class="picker-empty" role="menuitem" aria-disabled="true">{chatRoot ? "No other chats in this project" : "No chats without a project"}</div>
      {/each}
    </div>
  {/if}

  {#if pullProgress}
    <div class="pull-banner">
      <span class="pull-label">Downloading {pullProgress.model}</span>
      <div class="pull-bar-track">
        <div class="pull-bar-fill" style="width: {pullProgress.progressPct}%"></div>
      </div>
      <span class="pull-pct">{pullProgress.progressPct}%</span>
    </div>
  {/if}

  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
  <div class="messages-scroll" bind:this={scrollContainer} use:follower.action tabindex="0" role="region" aria-label="Conversation">
    {#if conversation.messages.length === 0 && !isStreaming}
      <div class="empty-state">
        {#if !chatRoot}
          <NoProjectPrompt startsNow={startsNow} onPick={pickProject} onNewProject={() => onNewProject?.()} onOpenFolder={() => onOpenFolder?.()} onClone={() => onClone?.()} onScratch={onScratch && (() => onScratch?.())} onCloud={onCloud && (() => onCloud?.())} />
        {:else}
          <p>Ask for a change in {projectName(chatRoot)}. Mode: <strong>{modeOption(mode).title}</strong>.</p>
          <p class="hint">Type @ to add a file · <DocLink path="guide/ide-integration">How coding chats work</DocLink></p>
        {/if}
      </div>
    {:else}
      <div class="messages">
        {#each conversation.messages as msg, i (msg.id)}
          <ChatMessage
            role={msg.role as "user" | "assistant"}
            content={msg.content}
            toolEvents={msg.toolEvents}
            networkTaskId={msg.networkTaskId}
            turnId={msg.turnId}
            changedFiles={msg.changedFiles}
            usage={msg.usage}
            notice={msg.notice}
            onFilesReverted={onFilesChanged}
            {onOpenPath}
            {onPreview}
            onOpenInEditor={onApplyCode}
            model={$computeChoice}
            onUseAuto={msg === conversation.messages.at(-1) && !isStreaming ? useAutoAndResend : undefined}
            onTryFallback={msg === conversation.messages.at(-1) && !isStreaming && !usePortalChat ? tryFallbackAndResend : undefined}
            workedMs={msg.role === "assistant" ? turnMs(conversation.messages, i) : undefined}
            ranWhere={msg.role === "assistant" ? codeReplyWhere(msg) : undefined}
          />
          {#if conversation.summary?.throughId === msg.id}<CompactionNote savedTokens={conversation.summary.savedTokens} />{/if}
        {/each}
        {#if interrupted}
          <InterruptedReply onContinue={continueInterrupted} disabled={!chatRoot} />
        {/if}
        {#if isStreaming && (streamingContent || streamingToolEvents.length > 0)}
          <ChatMessage
            role="assistant"
            content={streamingContent}
            streaming={true}
            {streamProgress}
            toolEvents={streamingToolEvents}
            onOpenInEditor={onApplyCode}
            onToolApproval={handleToolApproval}
            onToolAlways={(id) => handleToolApproval(id, true, true)}
            onToolForRun={(id) => handleToolApproval(id, true, false, true)}
            onToolSession={(id) => handleToolApproval(id, true, false, false, true)}
            onCostChoice={remoteTurn ? undefined : handleCostChoice}
            costNotes={streamingCostNotes}
          />
        {/if}
        {#if pendingPlan}
          <PlanApproval onApprove={approvePlan} onRevise={() => chatInput?.focus()} />
        {/if}
      </div>
    {/if}
    {#if chatRoot}<QuoteSelection scope={scrollContainer} onQuote={(b) => void chatInput?.insertQuote(b)} />{/if}
    <JumpToLatest visible={!follow.atBottom && (conversation.messages.length > 0 || isStreaming)} unseen={follow.unseen} onJump={follower.jump} />
  </div>

  {#if chatRoot && helperTree.items.length}
    <div class="helper-tree">
      <TentacleTree
        tree={helperTree}
        canAct={true}
        onCancel={(tid) => void helperAct(() => tentacleCancel(conversation.id, tid))}
        onMerge={(tid, ok) => void helperAct(async () => {
          const r = (await tentacleMerge(conversation.id, tid, ok)) as { tentacle?: unknown } | undefined;
          if (r?.tentacle) helperTree = applyTentacleEvent(helperTree, { type: "tentacle_merge", seq: 0, at: Date.now(), tentacle: r.tentacle } as SessionEvent);
        })}
      />
    </div>
  {/if}

  <div class="panel-input">
    {#if cloudHandback && chatRoot}
      <CodeCloudAsk handback={cloudHandback} projectRoot={chatRoot} onDone={() => { dismissHandback(conversation.id, cloudHandback?.epoch); cloudDismissed = cloudHandback?.epoch ?? null; gateHandback = null; }} />
    {/if}
    {#if cloudProblem}<div class="cloud-problem" role="alert">{cloudProblem}</div>{/if}
    {#if !chatRoot && !startsNow}
      {#if conversation.messages.length > 0}
        <NoProjectPrompt compact onPick={(r) => onPickProject?.(r)} onNewProject={() => onNewProject?.()} onOpenFolder={() => onOpenFolder?.()} onClone={() => onClone?.()} />
      {/if}
    {:else}
      {#if !usePortalChat}<BackgroundTasks list={taskList} onStop={stopBackgroundTask} loadTranscript={taskTranscript} />{/if}
      <ChatInput
        bind:this={chatInput}
        onSend={handleSend}
        placeholder={chatRoot ? `Ask about ${projectName(chatRoot)}… (@ to add a file)` : startingScratch ? "Making a scratch folder…" : "What should it build or change?"}
        streaming={isStreaming}
        onStop={stop}
        attach={{ vision: usePortalChat ? NO_VISION : visionFor($computeChoice), who: "This model" }}
        mentions={(q) => mentionSuggestions(q, (x) => fsFind(x, 8))}
      >
        {#snippet controls()}
          <ComputePicker selected={$computeChoice} onSelect={(id) => computeChoice.set(id)} />
          {#if !usePortalChat}
            <ContextMeter tokens={contextSize} busy={compacting} note={compactNote} disabled={isStreaming} onCompact={compactConversation} />
            <HelpersPicker {helpers} onChange={setHelpers} />
            <PermissionModePicker {mode} onChange={setMode} allowFull project={conversation.projectRoot ?? chatRoot ?? null} />
          {/if}
        {/snippet}
      </ChatInput>
      {#if !usePortalChat}<PremiumModelHint choice={$computeChoice} chatId={conversation.id} />{/if}
    {/if}
  </div>
</div>

<style>
  .helper-tree { padding: 0 12px; max-height: 40vh; overflow-y: auto; }
  .choose-row { display: flex; align-items: center; min-height: 36px; padding: 0 12px 0 16px; flex-shrink: 0; }
  .editor-chat-panel {
    display: flex;
    flex-direction: column;
    height: 100%;
    overflow: hidden;
  }

  .editor-chat-panel {
    position: relative;
  }
  /* A floating title pill in the middle, round controls on the right; no bar under it. */
  .panel-header {
    position: relative;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    min-height: 48px;
    padding: 6px 10px;
    flex-shrink: 0;
  }
  .header-actions {
    position: absolute;
    right: 10px;
    top: 50%;
    transform: translateY(-50%);
    display: flex;
    gap: 6px;
  }
  .conversation-selector {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    max-width: calc(100% - 96px);
    min-height: 32px;
    padding: 3px 14px 3px 18px;
    border: 0.5px solid var(--border-strong);
    border-radius: 999px;
    background: color-mix(in srgb, var(--bg-elevated) 72%, transparent);
    -webkit-backdrop-filter: saturate(1.4) blur(14px);
    backdrop-filter: saturate(1.4) blur(14px);
    box-shadow: var(--shadow-sm);
    color: var(--text-primary);
    font: inherit;
    font-size: var(--fs-sm);
    font-weight: 600;
    line-height: 1.2;
    cursor: pointer;
    min-width: 0;
    transition: background 0.15s;
  }
  .conversation-selector:hover,
  .conversation-selector[aria-expanded="true"] {
    background: var(--bg-elevated);
  }
  .convo-lines {
    display: flex;
    flex-direction: column;
    align-items: center;
    min-width: 0;
  }
  .convo-title-text {
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .conversation-picker {
    position: absolute;
    top: 50px;
    left: 8px;
    right: 8px;
    background: var(--bg-elevated);
    border: 0.5px solid var(--border-strong);
    border-radius: var(--radius-md);
    box-shadow: var(--shadow-lg);
    z-index: 10;
    max-height: 320px;
    overflow-y: auto;
    padding: 4px;
  }

  .picker-empty {
    padding: 16px;
    text-align: center;
    color: var(--text-muted);
    font-size: 13px;
  }

  .picker-item {
    display: flex;
    flex-direction: column;
    gap: 2px;
    width: 100%;
    padding: 8px 10px;
    border: none;
    background: none;
    color: var(--text-primary);
    cursor: pointer;
    border-radius: var(--radius-sm);
    text-align: left;
    transition: background 0.1s;
  }
  .picker-item:hover {
    background: var(--bg-surface);
  }
  .picker-item.active {
    border-left: 2px solid var(--accent);
    padding-left: 8px;
  }
  .picker-title {
    font-size: 13px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .picker-time {
    font-size: 11px;
    color: var(--text-muted);
  }

  .messages-scroll {
    flex: 1;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
  }

  .empty-state {
    flex: 1;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 4px;
    padding: 24px;
  }
  .empty-state p {
    color: var(--text-secondary);
    font-size: var(--fs-sm);
    line-height: var(--lh-ui);
    text-align: center;
    max-width: 320px;
    margin: 0;
  }
  .empty-state p.hint {
    color: var(--text-secondary);
    font-size: var(--fs-xs);
  }


  .messages {
    display: flex;
    flex-direction: column;
    gap: 20px;
    padding: 16px;
    /* The panel is narrow: 14 px prose. Full width when the panel is the whole view. */
    --prose-size: var(--fs-base);
  }

  .cloud-problem {
    margin: 0 0 8px;
    font-size: 12px;
    color: var(--danger);
  }
  .panel-input {
    padding: 4px 12px 12px;
    flex-shrink: 0;
  }
  /* The whole view: reading width, like the Chat view. */
  .wide .messages, .wide .panel-input {
    width: 100%;
    max-width: 760px;
    margin: 0 auto;
    box-sizing: border-box;
  }
  .wide .messages {
    padding: 24px;
    gap: 24px;
    --prose-size: var(--fs-md);
  }
  .wide .panel-input {
    padding: 4px 24px 16px;
    --prose-size: var(--fs-md);
  }
  .pull-banner {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px 12px;
    background: var(--bg-surface);
    border-bottom: 0.5px solid var(--border);
    font-size: 11px;
    color: var(--text-secondary);
    flex-shrink: 0;
  }
  .pull-label {
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    max-width: 160px;
  }
  .pull-bar-track {
    flex: 1;
    height: 3px;
    background: var(--border);
    border-radius: 2px;
    overflow: hidden;
  }
  .pull-bar-fill {
    height: 100%;
    background: var(--accent);
    border-radius: 2px;
    transition: width 0.3s ease;
  }
  .pull-pct {
    min-width: 28px;
    text-align: right;
    font-variant-numeric: tabular-nums;
  }
</style>
