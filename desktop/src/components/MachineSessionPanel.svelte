<script lang="ts">
  // A Code session on another of the account's machines (account-code.ts): its transcript, what it
  // is doing, approvals, Stop and a composer. The transcript comes from the account's copy first
  // (GET /portal/api/code/sessions/:id/account, at once, whatever the Mac is doing); the Mac adds
  // its live state through the portal relay the web's Code page and the iPhone use (POST
  // /portal/api/code/:agentId/commands). Nothing runs here; the session runs on its own Mac (or in
  // the cloud while that Mac is away).
  import { onDestroy } from "svelte";
  import { Laptop, Square } from "@lucide/svelte";
  import MarkdownRenderer from "./MarkdownRenderer.svelte";
  import { codeStepUpWithCode, machineCommandResult, machineSessionAccount } from "../lib/api";
  import { E2E_AWAY_LINE, mergeTails, parseCloudSnapshot, type CloudSnapshot, type CloudTailItem } from "../lib/cloud-sessions";
  import { chatE2E, chatE2EAvailable } from "../lib/chat-e2e-app";
  import { cloudTurnFor, openAccountRead, sealAwayMessage } from "../lib/session-e2e-sync";
  import { machineLine, sessionLine, type RemoteCodeMachine, type RemoteCodeSession } from "../lib/account-code";
  import JumpToLatest from "./JumpToLatest.svelte";
  import { createFollower, type FollowState } from "../lib/follow-bottom";

  interface Props {
    machine: RemoteCodeMachine;
    session: RemoteCodeSession;
  }
  let { machine, session }: Props = $props();

  let snap = $state<CloudSnapshot | null>(null);
  /** The account's copy of the thread (read first; the Mac's live snapshot adds the newest). */
  let accountTail = $state<CloudTailItem[]>([]);
  let loadError = $state<string | null>(null);
  let draft = $state("");
  let sending = $state(false);
  let sendError = $state<string | null>(null);
  /** Sent here, until the snapshot shows them. */
  let local = $state<CloudTailItem[]>([]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let alive = true;
  /** The portal asked this app's session to confirm it's you first (step_up_required): then `retry`. */
  let stepUp = $state<{ methods: string[]; message: string; retry: () => Promise<void> } | null>(null);
  let stepUpCode = $state("");
  let stepUpBusy = $state(false);

  const canSend = $derived(machine.controls === "on" || !machine.online);
  const working = $derived(!!snap?.running || (snap?.session.queued ?? 0) > 0);
  const tail = $derived(mergeTails(accountTail, snap?.tail ?? []));
  const messages = $derived([...tail, ...local.filter((m) => !tail.some((t) => t.role === "user" && t.content === m.content))]);
  // End-to-end encrypted with its Mac away: messages go sealed; the cloud runs them with a turn key
  // from this device (e2eCloud), or else they wait for the Mac (said in one line: the portal's reason and fix).
  const e2eAway = $derived(!!snap?.session.e2e && !machine.online);
  const statusLine = $derived(
    e2eAway && !snap?.session.e2eCloud ? (snap?.session.e2eAway ?? E2E_AWAY_LINE) : snap ? (snap.pending.length > 0 ? "Waiting for your approval" : snap.running ? snap.running.text || "Working…" : machine.online ? machineLine(machine) : sessionLine(session)) : sessionLine(session),
  );

  function errorText(err: unknown): string {
    const e = (err ?? {}) as { code?: string; status?: number; message?: string };
    switch (e.code) {
      case "relay_off":
        return "Turn on Code from your phone in its desktop app to follow it from here.";
      case "view_only":
        return "Its desktop app shares this session read-only.";
      case "not_your_machine":
        return "Its desktop app isn't on the account signed in here.";
      case "agent_not_connected":
      case "timeout":
        return "Its desktop app isn't answering right now. It picks up when it's back.";
      case "not_authenticated":
        return "Sign in to EdgeCoder to follow your sessions.";
    }
    if (e.status === 0) return "Can't reach EdgeCoder right now. Check your connection.";
    return e.message || "That didn't go through. Try again.";
  }
  /** True when the error asks for a step-up: the confirm form shows, and `retry` runs after it. */
  function askedStepUp(err: unknown, retry: () => Promise<void>): boolean {
    const e = (err ?? {}) as { code?: string; message?: string; methods?: string[] };
    if (e.code !== "step_up_required") return false;
    stepUp = { methods: e.methods ?? [], message: e.message || "Confirm it's you to send commands to your Mac.", retry };
    stepUpCode = "";
    return true;
  }
  async function confirmStepUp() {
    const s = stepUp;
    if (!s || !stepUpCode.trim() || stepUpBusy) return;
    stepUpBusy = true;
    try {
      await codeStepUpWithCode(stepUpCode.trim());
      stepUp = null;
      stepUpCode = "";
      await s.retry();
    } catch (err) {
      const e = (err ?? {}) as { code?: string };
      sendError = e.code === "two_factor_rate_limited" ? "Too many wrong codes. Wait 15 minutes and try again." : e.code === "two_factor_code_invalid" ? "That code is not right." : errorText(err);
    }
    stepUpBusy = false;
  }

  /** Sealed messages and title opened here (this device's chat key), where end-to-end encryption is wired. */
  function opened(raw: unknown): Promise<unknown> {
    return chatE2EAvailable() ? openAccountRead(chatE2E, raw).catch(() => raw) : Promise.resolve(raw);
  }

  /**
   * Its Mac away and the session end-to-end encrypted: the message sealed here, with a turn key and
   * the history opened here when the cloud can run it (docs/chat-e2e.md "Cloud turns"), else kept
   * for the Mac. False: send it as usual.
   */
  async function sendSealed(text: string): Promise<boolean> {
    if (!e2eAway || !snap?.conversationId || !chatE2EAvailable()) return false;
    const sealed = await sealAwayMessage(chatE2E, snap.conversationId, text);
    if (!sealed) return false;
    const cloud = snap.session.e2eCloud ? await cloudTurnFor(chatE2E, snap.conversationId, tail, text) : null;
    try {
      await machineCommandResult(session.agentId, "message", { sessionId: session.sessionId, e2e: sealed, ...(cloud ? { cloud } : {}) });
      return true;
    } catch (err) {
      // The Mac came back meanwhile: it takes the message as usual.
      if ((err as { code?: string })?.code === "agent_connected") return false;
      throw err;
    }
  }

  async function load(agentId: string, id: string) {
    // The account's copy first: shown at once, whether or not its Mac is online.
    let fromAccount = false;
    try {
      const a = parseCloudSnapshot(await opened(await machineSessionAccount(agentId, id)));
      if (!alive || id !== session.sessionId) return;
      if (a) {
        fromAccount = true;
        accountTail = a.tail;
        if (!snap || !machine.online) snap = a;
        loadError = null;
      }
    } catch {
      // The Mac may still answer below.
    }
    if (fromAccount && !machine.online) return;
    try {
      // With the account's copy on screen, the Mac's live state gets a few seconds, then waits for the next poll.
      const s = parseCloudSnapshot(await opened(await machineCommandResult(agentId, "snapshot", { sessionId: id }, fromAccount ? 6_000 : 20_000)));
      if (!alive || id !== session.sessionId) return;
      if (s) snap = s;
      loadError = null;
    } catch (err) {
      if (alive && id === session.sessionId && !fromAccount) loadError = errorText(err);
    }
  }
  function schedule(agentId: string, id: string) {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      if (!document.hidden) await load(agentId, id);
      if (alive && id === session.sessionId) schedule(agentId, id);
    }, working || local.length ? 3_000 : 10_000);
  }
  // Scroll (follow-bottom.ts): opens at the latest messages and follows new ones only while the
  // reader is at the bottom; "Jump to latest" shows when they scrolled up.
  let follow = $state<FollowState>({ atBottom: true, unseen: false });
  const follower = createFollower((s) => (follow = s));
  // App's machine list is polled (a fresh `session` object every 15 s): only a different session
  // starts over. Reading `session.*` in the effect would rerun it on every poll, clear the transcript
  // ("Loading the session…") and drop the reader back at the top.
  const agentId = $derived(session.agentId);
  const sessionId = $derived(session.sessionId);
  $effect(() => {
    const a = agentId;
    const id = sessionId;
    snap = null;
    accountTail = [];
    local = [];
    follower.reset();
    void load(a, id).then(() => schedule(a, id));
  });
  // New snapshot content (not every poll: a poll that brings nothing new leaves the view alone):
  // followed at the bottom, else marked unseen for Jump to latest.
  const contentKey = $derived(`${messages.length}|${messages.at(-1)?.id ?? ""}|${messages.at(-1)?.content.length ?? 0}|${messages.at(-1)?.steps?.length ?? 0}|${snap?.running?.text ?? ""}`);
  $effect(() => {
    void contentKey;
    follower.contentChanged();
  });
  onDestroy(() => {
    alive = false;
    clearTimeout(timer);
  });

  async function send() {
    const text = draft.trim();
    if (!text || sending) return;
    sending = true;
    sendError = null;
    draft = "";
    local = [...local, { id: `local-${Date.now()}`, role: "user", content: text, at: Date.now() }];
    follower.reset();
    try {
      if (!(await sendSealed(text))) await machineCommandResult(session.agentId, "message", { sessionId: session.sessionId, text });
      await load(session.agentId, session.sessionId);
      schedule(session.agentId, session.sessionId);
    } catch (err) {
      if (!askedStepUp(err, send)) sendError = errorText(err);
      draft = text;
      local = local.filter((m) => m.content !== text);
    }
    sending = false;
  }

  async function answer(callId: string, approved: boolean) {
    try {
      await machineCommandResult(session.agentId, "approve", { sessionId: session.sessionId, callId, approved });
      await load(session.agentId, session.sessionId);
    } catch (err) {
      if (!askedStepUp(err, () => answer(callId, approved))) sendError = errorText(err);
    }
  }

  async function stop() {
    try {
      await machineCommandResult(session.agentId, "cancel", { sessionId: session.sessionId });
      await load(session.agentId, session.sessionId);
    } catch (err) {
      sendError = errorText(err);
    }
  }

  function when(ms: number) {
    return ms ? new Date(ms).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "";
  }
</script>

<section class="machine-session" aria-label={session.title} data-testid="machine-session">
  <header class="ms-head">
    <Laptop size={18} aria-hidden="true" />
    <div class="ms-who">
      <h2>{snap?.session.title || session.title}</h2>
      <p class="ms-sub">{session.projectName ? `${session.projectName} · ` : ""}<span role="status">{statusLine}</span></p>
    </div>
    {#if working && canSend}
      <button class="ms-stop" type="button" onclick={() => void stop()} title="Stop the turn"><Square size={12} /> Stop</button>
    {/if}
  </header>

  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
  <div class="ms-thread" aria-live="polite" use:follower.action tabindex="0" role="region" aria-label="Conversation">
    {#if !snap && !loadError}
      <p class="ms-empty">Loading the session…</p>
    {:else if messages.length === 0 && snap}
      <p class="ms-empty">No messages yet.</p>
    {/if}
    {#each messages as m (m.id)}
      {#if m.role === "event"}
        <p class="ms-event">{m.content}{#if m.at} · {when(m.at)}{/if}</p>
      {:else}
        <article class="ms-msg" class:user={m.role === "user"}>
          <div class="ms-msg-head"><span class="ms-msg-who">{m.role === "user" ? (m.by === "web" ? "You (web)" : "You") : "EdgeCoder"}</span> <time>{when(m.at)}</time></div>
          {#if m.steps?.length}
            <ul class="ms-steps">
              {#each m.steps as st, i (i)}<li><span class="ms-tool">{st.tool}</span> {st.detail ?? ""}</li>{/each}
            </ul>
          {/if}
          <MarkdownRenderer source={m.content} />
        </article>
      {/if}
    {/each}
    {#if snap?.running}
      <p class="ms-event">{snap.running.text || "Working…"}</p>
    {/if}
    <JumpToLatest visible={!follow.atBottom && messages.length > 0} unseen={follow.unseen} onJump={follower.jump} />
  </div>

  {#each snap?.pending ?? [] as p (p.callId)}
    <div class="ms-approval" role="group" aria-label="Approval for {p.tool}">
      <div class="ms-approval-text"><strong>{p.tool}</strong>{#if p.detail}<code>{p.detail}</code>{/if}</div>
      {#if p.approvable !== false && canSend}
        <button type="button" class="primary" onclick={() => void answer(p.callId, true)}>Allow</button>
        <button type="button" onclick={() => void answer(p.callId, false)}>Deny</button>
      {:else}
        <span class="ms-note">Answer it in the desktop app.</span>
      {/if}
    </div>
  {/each}

  {#if loadError}<p class="ms-error" role="alert">{loadError}</p>{/if}
  {#if sendError}<p class="ms-error" role="alert">{sendError}</p>{/if}
  {#if stepUp}
    <form class="ms-stepup" data-testid="machine-session-step-up" onsubmit={(e) => { e.preventDefault(); void confirmStepUp(); }}>
      <p class="ms-note">{stepUp.message}</p>
      {#if stepUp.methods.includes("totp")}
        <label class="visually-hidden" for="machine-session-step-up">Authenticator code</label>
        <input id="machine-session-step-up" autocomplete="one-time-code" placeholder="Authenticator or recovery code" bind:value={stepUpCode} />
        <button class="btn" type="submit" disabled={stepUpBusy || !stepUpCode.trim()}>Confirm</button>
      {:else}
        <p class="ms-note">The desktop app confirms with an authenticator app: add one in Settings, Profile on the web.</p>
      {/if}
      <button type="button" onclick={() => (stepUp = null)}>Cancel</button>
    </form>
  {/if}
  {#if canSend}
    <form class="ms-composer" onsubmit={(e) => { e.preventDefault(); void send(); }}>
      <label class="visually-hidden" for="machine-session-input">Message the session</label>
      <textarea id="machine-session-input" rows="2" bind:value={draft} placeholder="Message the session…" onkeydown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); void send(); } }}></textarea>
      <button class="btn" type="submit" disabled={sending || !draft.trim()}>Send</button>
    </form>
  {:else}
    <p class="ms-empty ms-viewonly">Its desktop app shares this session read-only.</p>
  {/if}
</section>

<style>
  .machine-session { display: flex; flex-direction: column; height: 100%; min-height: 0; }
  .ms-head { display: flex; gap: 10px; align-items: center; padding: 12px 18px; border-bottom: 0.5px solid var(--border); color: var(--text-secondary); }
  .ms-who { flex: 1; min-width: 0; }
  .ms-who h2 { font-size: 15px; margin: 0; color: var(--text-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .ms-sub { margin: 2px 0 0; font-size: 12px; color: var(--text-secondary); }
  .ms-stop { display: inline-flex; align-items: center; gap: 4px; font-size: 12px; }
  .ms-thread { flex: 1; overflow-y: auto; padding: 12px 18px; max-width: 820px; width: 100%; margin: 0 auto; box-sizing: border-box; }
  .ms-msg { padding: 10px 0; border-bottom: 0.5px solid var(--border); font-size: 14px; }
  .ms-msg-head { font-size: 11px; color: var(--text-secondary); margin-bottom: 4px; }
  .ms-msg-who { font-weight: 700; text-transform: uppercase; letter-spacing: 0.4px; }
  .ms-msg.user .ms-msg-who { color: var(--accent); }
  .ms-steps { list-style: none; margin: 0 0 6px; padding: 0; font-size: 12px; color: var(--text-secondary); }
  .ms-tool { font-family: var(--font-mono); }
  .ms-event, .ms-empty, .ms-note { font-size: 12px; color: var(--text-secondary); margin: 6px 0; }
  .ms-viewonly { margin: 8px 18px 12px; }
  .ms-approval { display: flex; align-items: center; gap: 8px; margin: 0 18px 8px; padding: 10px 12px; border: 0.5px solid var(--border); border-radius: 10px; background: var(--bg-surface); font-size: 12.5px; }
  .ms-approval-text { flex: 1; min-width: 0; display: flex; gap: 8px; overflow: hidden; }
  .ms-approval-text code { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .ms-approval button { padding: 4px 10px; border: 0.5px solid var(--border-strong); border-radius: 7px; background: var(--bg-base); color: var(--text-primary); font-size: 12px; cursor: pointer; white-space: nowrap; }
  .ms-approval button.primary { background: var(--accent); border-color: var(--accent); color: var(--on-accent); }
  .ms-error { color: var(--danger); font-size: 12px; margin: 0 18px; }
  .ms-stepup { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin: 6px 18px; }
  .ms-stepup .ms-note { flex-basis: 100%; margin: 0; }
  .ms-composer { display: flex; gap: 8px; padding: 10px 18px; align-items: flex-end; max-width: 820px; width: 100%; margin: 0 auto; box-sizing: border-box; }
  .ms-composer textarea { flex: 1; resize: vertical; min-height: 40px; font: inherit; }
  .visually-hidden { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
</style>
