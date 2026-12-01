<script lang="ts">
  // A bit that runs through another of the account's desktop apps, opened here (never in the
  // browser): its conversation, a composer, and pause / resume / stop. Everything goes through the
  // portal's relay (GET /portal/api/bots/:agentId/:botId, POST …/commands; src/portal/routes/bots.ts),
  // the same chain the web and the iPhone use. A bit is an account item: nothing here names the
  // machine it runs on (owner, 2026-12-01); at most "Desktop connected". While its desktop is away,
  // messages go to the cloud when the bit can continue there (cloud failover), else they wait.
  import { onDestroy } from "svelte";
  import BotAvatar from "../components/BotAvatar.svelte";
  import MarkdownRenderer from "../components/MarkdownRenderer.svelte";
  import RanNote from "../components/RanNote.svelte";
  import { bitReplyWhere } from "../lib/ran-note";
  import { getRemoteBit, remoteBitCommand, type CloudBotMessage, type RemoteBitAnswer } from "../lib/api";
  import type { RemoteBit } from "../lib/account-bits";
  import type { BotStatus } from "../lib/bots";
  import { colorFromName } from "../lib/bot-avatar";
  import { refreshCloudBots } from "../lib/bots-store";

  interface Props {
    bit: RemoteBit;
  }
  let { bit }: Props = $props();

  let answer = $state<RemoteBitAnswer | null>(null);
  let draft = $state("");
  let busy = $state(false);
  let error = $state<string | null>(null);
  let local = $state<CloudBotMessage[]>([]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let alive = true;

  const KNOWN = new Set(["idle", "running", "needs_approval", "paused", "over_budget", "out_of_csats", "waiting_network", "error", "needs_folder"]);
  const detail = $derived(answer?.bot ?? null);
  const status = $derived(detail?.status ?? bit.status);
  const enabled = $derived(detail?.enabled ?? bit.enabled);
  const working = $derived(status === "running");
  const connected = $derived(answer ? answer.machine?.online === true : bit.connected);
  /** Messages reach it now: its desktop is connected and takes them, or the cloud carries on for it. */
  const canMessage = $derived(!!bit.agentId && !!answer && ((connected && answer.machine?.controls === "on") || answer.runner?.canMessage === true));
  const canControl = $derived(!!bit.agentId && connected && answer?.machine?.controls === "on");
  const tail = $derived(detail?.tail ?? []);
  const messages = $derived([...tail, ...local.filter((m) => !tail.some((t) => t.role === "user" && t.content === m.content))]);
  const line = $derived(working ? (detail?.activity && !/^(Auto|Compute): /.test(detail.activity) ? `Working: ${detail.activity}` : "Working…") : bit.statusLine || (enabled ? "Idle" : "Paused"));
  /** The one neutral line about where it runs: never a machine name. */
  const where = $derived(
    !bit.agentId
      ? "Messages reach it when its desktop app is connected."
      : connected
        ? answer?.machine?.controls === "on" || !answer ? "Desktop connected" : "Its desktop app shares it read-only."
        : answer?.runner?.text && answer.runner.state !== "machine"
          ? answer.runner.text
          : "Messages run when its desktop app is back.",
  );

  async function load(b: RemoteBit) {
    if (!b.agentId) return;
    try {
      const a = await getRemoteBit(b.agentId, b.id);
      if (b.id !== bit.id || !alive) return;
      answer = a;
      error = null;
    } catch (err) {
      if (b.id === bit.id) error = (err as Error).message === "no_such_bot" ? null : (err as Error).message;
    }
  }
  function schedule(b: RemoteBit) {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      await load(b);
      if (alive && b.id === bit.id) schedule(b);
    }, working || local.length ? 2_500 : 8_000);
  }
  $effect(() => {
    const b = bit;
    void b.id;
    answer = null;
    local = [];
    error = null;
    void load(b).then(() => schedule(b));
  });
  onDestroy(() => {
    alive = false;
    clearTimeout(timer);
  });

  async function send() {
    const text = draft.trim();
    if (!text || busy || !bit.agentId || !canMessage) return;
    busy = true;
    draft = "";
    local = [...local, { id: `local-${Date.now()}`, role: "user", content: text, atMs: Date.now() }];
    try {
      await remoteBitCommand(bit.agentId, bit.id, "message", { content: text });
      await load(bit);
    } catch (err) {
      error = (err as Error).message;
      draft = text;
      local = local.filter((m) => m.content !== text);
    }
    busy = false;
  }
  async function control(action: "pause" | "resume" | "stop") {
    if (busy || !bit.agentId) return;
    busy = true;
    try {
      await remoteBitCommand(bit.agentId, bit.id, action);
      await load(bit);
      void refreshCloudBots();
    } catch (err) {
      error = (err as Error).message;
    }
    busy = false;
  }
  function when(ms: number) {
    return new Date(ms).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  }
</script>

<section class="remote-bit" aria-label={bit.name} data-testid="remote-bit">
  <header class="rb-head">
    <BotAvatar name={bit.name} color={detail?.color ?? bit.color ?? colorFromName(bit.name)} shape={detail?.avatarShape ?? bit.avatarShape} status={(KNOWN.has(status) ? status : "idle") as BotStatus} size={32} decorative />
    <div class="rb-who">
      <h2>{bit.name}{#if bit.role}<span class="rb-role"> · {bit.role}</span>{/if}</h2>
      <p class="rb-sub"><span role="status">{line}</span>{#if where}<span class="rb-where" class:live={connected}> · {where}</span>{/if}</p>
    </div>
    {#if canControl}
      <div class="rb-actions">
        {#if working}<button class="btn" type="button" disabled={busy} onclick={() => void control("stop")}>Stop</button>{/if}
        {#if enabled}
          <button class="btn" type="button" disabled={busy} onclick={() => void control("pause")}>Pause</button>
        {:else}
          <button class="btn" type="button" disabled={busy} onclick={() => void control("resume")}>Resume</button>
        {/if}
      </div>
    {/if}
  </header>
  <div class="rb-thread" aria-live="polite">
    {#if !bit.agentId}
      <p class="rb-empty">Its conversation shows here once its desktop app is connected.</p>
    {:else if !answer && !error}
      <p class="rb-empty">Loading…</p>
    {:else if messages.length === 0}
      <p class="rb-empty">No messages yet.</p>
    {/if}
    {#each messages as m (m.id)}
      {#if m.role === "event"}
        <p class="rb-event">{m.content} · {when(m.atMs)}</p>
      {:else}
        <article class="rb-msg" class:user={m.role === "user"}>
          <div class="rb-msg-head"><span class="rb-msg-who">{m.role === "user" ? "You" : bit.name}</span> <time>{when(m.atMs)}</time></div>
          <MarkdownRenderer source={m.content} />
          {#if m.role === "assistant"}<RanNote where={bitReplyWhere(m)} />{/if}
        </article>
      {/if}
    {/each}
  </div>
  {#if error}<p class="rb-error" role="alert">{error}</p>{/if}
  <form class="rb-composer" onsubmit={(e) => { e.preventDefault(); void send(); }}>
    <label class="visually-hidden" for="remote-bit-input">Message {bit.name}</label>
    <textarea id="remote-bit-input" rows="2" bind:value={draft} disabled={!canMessage} placeholder={canMessage ? `Message ${bit.name}…` : "Messages run when its desktop app is back"} onkeydown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); void send(); } }}></textarea>
    <button class="btn" type="submit" disabled={busy || !canMessage || !draft.trim()}>Send</button>
  </form>
</section>

<style>
  .remote-bit { display: flex; flex-direction: column; height: 100%; min-height: 0; }
  .rb-head { display: flex; gap: 10px; align-items: center; padding: 12px 18px; border-bottom: 0.5px solid var(--border); }
  .rb-who { flex: 1; min-width: 0; }
  .rb-who h2 { font-size: 15px; margin: 0; }
  .rb-role { color: var(--text-secondary); font-weight: 500; }
  .rb-sub { margin: 2px 0 0; font-size: 12px; color: var(--text-secondary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .rb-where.live { color: var(--green); }
  .rb-actions { display: flex; gap: 6px; }
  .rb-thread { flex: 1; overflow-y: auto; padding: 12px 18px; max-width: 820px; width: 100%; margin: 0 auto; box-sizing: border-box; }
  .rb-msg { padding: 10px 0; border-bottom: 0.5px solid var(--border); font-size: 14px; }
  .rb-msg-head { font-size: 11px; color: var(--text-secondary); margin-bottom: 4px; }
  .rb-msg-who { font-weight: 700; text-transform: uppercase; letter-spacing: 0.4px; }
  .rb-msg.user .rb-msg-who { color: var(--accent); }
  .rb-event, .rb-empty { font-size: 12px; color: var(--text-secondary); margin: 6px 0; }
  .rb-error { color: var(--danger); font-size: 12px; margin: 0 18px; }
  .rb-composer { display: flex; gap: 8px; padding: 10px 18px 14px; align-items: flex-end; max-width: 820px; width: 100%; margin: 0 auto; box-sizing: border-box; }
  .rb-composer textarea { flex: 1; resize: vertical; min-height: 40px; font: inherit; }
  .visually-hidden { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
</style>
