<script lang="ts">
  // A Code session on another of the account's machines (account-code.ts): its transcript, what it
  // is doing, approvals, Stop and a composer, followed through the portal relay the web's Code page
  // and the iPhone use (POST /portal/api/code/:agentId/commands). Nothing runs here; the session
  // runs on its own Mac (or in the cloud while that Mac is away).
  import { onDestroy } from "svelte";
  import { Laptop, Square } from "@lucide/svelte";
  import MarkdownRenderer from "./MarkdownRenderer.svelte";
  import { machineCommandResult } from "../lib/api";
  import { parseCloudSnapshot, type CloudSnapshot, type CloudTailItem } from "../lib/cloud-sessions";
  import { machineLine, sessionLine, type RemoteCodeMachine, type RemoteCodeSession } from "../lib/account-code";

  interface Props {
    machine: RemoteCodeMachine;
    session: RemoteCodeSession;
  }
  let { machine, session }: Props = $props();

  let snap = $state<CloudSnapshot | null>(null);
  let loadError = $state<string | null>(null);
  let draft = $state("");
  let sending = $state(false);
  let sendError = $state<string | null>(null);
  /** Sent here, until the snapshot shows them. */
  let local = $state<CloudTailItem[]>([]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let alive = true;

  const canSend = $derived(machine.controls === "on" || !machine.online);
  const working = $derived(!!snap?.running || (snap?.session.queued ?? 0) > 0);
  const tail = $derived(snap?.tail ?? []);
  const messages = $derived([...tail, ...local.filter((m) => !tail.some((t) => t.role === "user" && t.content === m.content))]);
  const statusLine = $derived(
    snap ? (snap.pending.length > 0 ? "Waiting for your approval" : snap.running ? snap.running.text || "Working…" : machineLine(machine)) : sessionLine(session),
  );

  function errorText(err: unknown): string {
    const e = (err ?? {}) as { code?: string; status?: number; message?: string };
    switch (e.code) {
      case "relay_off":
        return `Turn on Code from your phone on ${machine.name} to follow it from here.`;
      case "view_only":
        return `${machine.name} shows its sessions here but takes no messages. Change it on that Mac.`;
      case "not_your_machine":
        return `${machine.name} isn't on the account signed in here.`;
      case "agent_not_connected":
      case "timeout":
        return `${machine.name} isn't answering right now. It picks up when it's back.`;
      case "not_authenticated":
        return "Sign in to EdgeCoder to follow your other Macs' sessions.";
    }
    if (e.status === 0) return "Can't reach EdgeCoder right now. Check your connection.";
    return e.message || "That didn't go through. Try again.";
  }

  async function load(agentId: string, id: string) {
    try {
      const s = parseCloudSnapshot(await machineCommandResult(agentId, "snapshot", { sessionId: id }));
      if (!alive || id !== session.sessionId) return;
      if (s) snap = s;
      loadError = null;
    } catch (err) {
      if (alive && id === session.sessionId) loadError = errorText(err);
    }
  }
  function schedule(agentId: string, id: string) {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      if (!document.hidden) await load(agentId, id);
      if (alive && id === session.sessionId) schedule(agentId, id);
    }, working || local.length ? 3_000 : 10_000);
  }
  $effect(() => {
    const agentId = session.agentId;
    const id = session.sessionId;
    snap = null;
    local = [];
    void load(agentId, id).then(() => schedule(agentId, id));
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
    try {
      await machineCommandResult(session.agentId, "message", { sessionId: session.sessionId, text });
      await load(session.agentId, session.sessionId);
      schedule(session.agentId, session.sessionId);
    } catch (err) {
      sendError = errorText(err);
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
      sendError = errorText(err);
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

<section class="machine-session" aria-label="{session.title}, a session on {machine.name}" data-testid="machine-session">
  <header class="ms-head">
    <Laptop size={18} aria-hidden="true" />
    <div class="ms-who">
      <h2>{snap?.session.title || session.title}</h2>
      <p class="ms-sub">On {machine.name}{session.projectName ? ` · ${session.projectName}` : ""} · <span role="status">{statusLine}</span></p>
    </div>
    {#if working && canSend}
      <button class="ms-stop" type="button" onclick={() => void stop()} title="Stop the turn running on {machine.name}"><Square size={12} /> Stop</button>
    {/if}
  </header>

  <div class="ms-thread" aria-live="polite">
    {#if !snap && !loadError}
      <p class="ms-empty">Loading the session from {machine.name}…</p>
    {:else if messages.length === 0 && snap}
      <p class="ms-empty">No messages yet.</p>
    {/if}
    {#each messages as m (m.id)}
      {#if m.role === "event"}
        <p class="ms-event">{m.content}{#if m.at} · {when(m.at)}{/if}</p>
      {:else}
        <article class="ms-msg" class:user={m.role === "user"}>
          <div class="ms-msg-head"><span class="ms-msg-who">{m.role === "user" ? "You" : "EdgeCoder"}</span> <time>{when(m.at)}</time></div>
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
  </div>

  {#each snap?.pending ?? [] as p (p.callId)}
    <div class="ms-approval" role="group" aria-label="Approval for {p.tool}">
      <div class="ms-approval-text"><strong>{p.tool}</strong>{#if p.detail}<code>{p.detail}</code>{/if}</div>
      {#if p.approvable !== false && canSend}
        <button type="button" class="primary" onclick={() => void answer(p.callId, true)}>Allow</button>
        <button type="button" onclick={() => void answer(p.callId, false)}>Deny</button>
      {:else}
        <span class="ms-note">Answer it on {machine.name}.</span>
      {/if}
    </div>
  {/each}

  {#if loadError}<p class="ms-error" role="alert">{loadError}</p>{/if}
  {#if sendError}<p class="ms-error" role="alert">{sendError}</p>{/if}
  {#if canSend}
    <form class="ms-composer" onsubmit={(e) => { e.preventDefault(); void send(); }}>
      <label class="visually-hidden" for="machine-session-input">Message the session on {machine.name}</label>
      <textarea id="machine-session-input" rows="2" bind:value={draft} placeholder="Message the session on {machine.name}…" onkeydown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); void send(); } }}></textarea>
      <button class="btn" type="submit" disabled={sending || !draft.trim()}>Send</button>
    </form>
  {:else}
    <p class="ms-empty ms-viewonly">{machine.name} shows its sessions here but takes no messages. Change it on that Mac.</p>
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
  .ms-composer { display: flex; gap: 8px; padding: 10px 18px; align-items: flex-end; max-width: 820px; width: 100%; margin: 0 auto; box-sizing: border-box; }
  .ms-composer textarea { flex: 1; resize: vertical; min-height: 40px; font: inherit; }
  .visually-hidden { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
</style>
