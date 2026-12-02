<script lang="ts">
  // A Code session that runs in the cloud (docs/cloud-workspaces.md): it belongs to no Mac. This
  // panel follows it through the portal like the web and the iPhone do (the snapshot command under
  // the virtual Cloud machine): its transcript, what the cloud is doing now, approvals, Stop and a
  // composer. Its commits go to an edgecoder/cloud/* branch; Pull checks that branch out in a local
  // checkout of the repository (only on a clean one), as for chats that continued in the cloud.
  import { onDestroy } from "svelte";
  import { open as openUrl } from "@tauri-apps/plugin-shell";
  import { Cloud, GitBranch, Square } from "@lucide/svelte";
  import MarkdownRenderer from "./MarkdownRenderer.svelte";
  import RanNote from "./RanNote.svelte";
  import { codeReplyWhere } from "../lib/ran-note";
  import BackgroundTasks from "./BackgroundTasks.svelte";
  import { emptyTasks } from "../lib/background-tasks";
  import { chooseCloudSessionRepo, cloudSessionCommand, getCloudSnapshot, pullCodeCloudBranch } from "../lib/api";
  import { cloudBranchUrl, cloudErrorText, cloudStatusText, cloudWorkBranch, localCheckoutFor, normalizeRepo, type CloudSessionSummary, type CloudSnapshot, type CloudTailItem } from "../lib/cloud-sessions";
  import { loadRecentProjects, projectName, projectRemote, tildePath } from "../lib/projects";
  import JumpToLatest from "./JumpToLatest.svelte";
  import { createFollower, type FollowState } from "../lib/follow-bottom";

  interface Props {
    session: CloudSessionSummary;
    /** The project open in the Code view (Pull prefers it when it's a checkout of the repository). */
    currentProject?: string | null;
    /** Pulled into a folder: open it. */
    onPulled?: (root: string) => void;
  }
  let { session, currentProject = null, onPulled }: Props = $props();

  let snap = $state<CloudSnapshot | null>(null);
  let loadError = $state<string | null>(null);
  let draft = $state("");
  let sending = $state(false);
  let sendError = $state<string | null>(null);
  /** Sent here, until the snapshot shows them. */
  let local = $state<CloudTailItem[]>([]);
  let pulling = $state(false);
  /** "Choose a repo to push" (a session started with no repository). */
  let chosenRepo = $state<string | null>(null);
  let repoDraft = $state("");
  let repoBusy = $state(false);
  let repoOpen = $state(false);
  const repo = $derived(session.repo ?? chosenRepo);
  let pullNote = $state<{ ok: boolean; text: string } | null>(null);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let alive = true;

  const branch = $derived(cloudWorkBranch(session.sessionId));
  const webUrl = $derived(cloudBranchUrl(repo, branch));
  const checkout = $derived(localCheckoutFor(repo, loadRecentProjects().map((r) => r.root), projectRemote, currentProject));

  async function chooseRepo(e: SubmitEvent) {
    e.preventDefault();
    const r = normalizeRepo(repoDraft);
    if (!r) {
      pullNote = { ok: false, text: "Use a GitHub repository as owner/repo." };
      return;
    }
    repoBusy = true;
    try {
      const out = await chooseCloudSessionRepo(session.sessionId, r);
      chosenRepo = out.repo;
      repoOpen = false;
      pullNote = { ok: true, text: out.pushed ? `Pushed to ${out.repo} on ${out.workBranch}.` : `It pushes to ${out.repo} on ${out.workBranch} from now on.` };
    } catch (err) {
      pullNote = { ok: false, text: cloudErrorText(err) };
    } finally {
      repoBusy = false;
    }
  }
  const working = $derived(!!snap?.running || (snap?.session.queued ?? 0) > 0);
  const tail = $derived(snap?.tail ?? []);
  const messages = $derived([...tail, ...local.filter((m) => !tail.some((t) => t.role === "user" && t.content === m.content))]);
  const statusLine = $derived(
    snap
      ? snap.pending.length > 0
        ? "Waiting for your approval"
        : snap.running
          ? snap.running.text || "Working…"
          : snap.session.queued > 0
            ? "Starting…"
            : cloudStatusText({ ...session, status: "idle", pendingApprovals: 0 })
      : cloudStatusText(session),
  );

  async function load(id: string) {
    try {
      const s = await getCloudSnapshot(id);
      if (!alive || id !== session.sessionId) return;
      if (s) snap = s;
      loadError = null;
    } catch (err) {
      if (alive && id === session.sessionId) loadError = cloudErrorText(err);
    }
  }
  function schedule(id: string) {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      await load(id);
      if (alive && id === session.sessionId) schedule(id);
    }, working || local.length ? 2_500 : 8_000);
  }
  // Scroll (follow-bottom.ts): opens at the latest messages and follows new ones only while the
  // reader is at the bottom; "Jump to latest" shows when they scrolled up.
  let follow = $state<FollowState>({ atBottom: true, unseen: false });
  const follower = createFollower((s) => (follow = s));
  // App's session list is polled (a fresh `session` object every 15 s): only a different session
  // starts over. Reading `session.sessionId` in the effect would rerun it on every poll, clear the
  // transcript ("Loading the session…") and drop the reader back at the top.
  const sessionId = $derived(session.sessionId);
  $effect(() => {
    const id = sessionId;
    snap = null;
    local = [];
    pullNote = null;
    follower.reset();
    void load(id).then(() => schedule(id));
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
      await cloudSessionCommand("message", { sessionId: session.sessionId, text });
      await load(session.sessionId);
      schedule(session.sessionId);
    } catch (err) {
      sendError = cloudErrorText(err);
      draft = text;
      local = local.filter((m) => m.content !== text);
    }
    sending = false;
  }

  async function answer(callId: string, approved: boolean) {
    try {
      await cloudSessionCommand("approve", { sessionId: session.sessionId, callId, approved });
      await load(session.sessionId);
    } catch (err) {
      sendError = cloudErrorText(err);
    }
  }

  async function stop() {
    try {
      await cloudSessionCommand("cancel", { sessionId: session.sessionId });
      await load(session.sessionId);
    } catch (err) {
      sendError = cloudErrorText(err);
    }
  }

  /** Pull the work branch into `root` (a clean checkout of the repository). */
  async function pullInto(root: string) {
    pulling = true;
    pullNote = null;
    try {
      const r = await pullCodeCloudBranch(root, branch);
      pullNote = { ok: r.ok, text: r.ok ? `Checked out ${branch} in ${projectName(root)}.` : r.message };
      if (r.ok) onPulled?.(root);
    } catch (err) {
      pullNote = { ok: false, text: err instanceof Error ? err.message : "Couldn't pull the branch." };
    } finally {
      pulling = false;
    }
  }
  async function pullChoose() {
    try {
      const { open } = await import("@tauri-apps/plugin-dialog");
      const picked = await open({ directory: true, multiple: false, title: `A checkout of ${session.repo ?? "the repository"}` });
      if (typeof picked === "string") await pullInto(picked);
    } catch {
      /* the picker was closed */
    }
  }
  function openOnGitHub() {
    if (webUrl) void openUrl(webUrl).catch(() => window.open(webUrl, "_blank", "noopener"));
  }
  function when(ms: number) {
    return ms ? new Date(ms).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "";
  }
</script>

<section class="cloud-session" aria-label="{session.title}, a session in the cloud" data-testid="cloud-session">
  <header class="cs-head">
    <Cloud size={18} aria-hidden="true" />
    <div class="cs-who">
      <h2>{snap?.session.title || session.title}</h2>
      <p class="cs-sub"><span class="cs-chip">Cloud</span> {repo ?? "No repo yet"}{session.branch ? ` · from ${session.branch}` : ""} · <span class="cs-status" role="status">{statusLine}</span></p>
    </div>
    {#if working}
      <button class="cs-stop" type="button" onclick={() => void stop()} title="Stop the turn running in the cloud"><Square size={12} /> Stop</button>
    {/if}
  </header>

  <div class="cs-branch" data-testid="cloud-session-branch">
    <GitBranch size={14} aria-hidden="true" />
    <span class="cs-branch-text">Changes go to <code>{branch}</code>{repo ? "" : " once you choose a repo"}</span>
    <span class="cs-branch-actions">
      {#if !repo}
        {#if repoOpen}
          <form class="cs-repo-form" onsubmit={chooseRepo}>
            <input type="text" bind:value={repoDraft} placeholder="owner/repo" aria-label="Repository to push to" spellcheck="false" autocomplete="off" disabled={repoBusy} />
            <button type="submit" class="primary" disabled={repoBusy}>{repoBusy ? "Pushing…" : "Push here"}</button>
          </form>
        {:else}
          <button type="button" class="primary" onclick={() => (repoOpen = true)}>Choose a repo to push</button>
        {/if}
      {:else}
      {#if checkout}
        <button type="button" class="primary" disabled={pulling} onclick={() => void pullInto(checkout)} title={tildePath(checkout)}>{pulling ? "Pulling…" : `Pull into ${projectName(checkout)}`}</button>
        <button type="button" disabled={pulling} onclick={() => void pullChoose()}>Other folder…</button>
      {:else}
        <button type="button" class="primary" disabled={pulling} onclick={() => void pullChoose()}>{pulling ? "Pulling…" : "Pull into a folder…"}</button>
      {/if}
      {#if webUrl}<button type="button" onclick={openOnGitHub}>Open on GitHub</button>{/if}
      {/if}
    </span>
  </div>
  {#if pullNote}<p class="cs-note" class:bad={!pullNote.ok} role={pullNote.ok ? "status" : "alert"}>{pullNote.text}</p>{/if}

  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
  <div class="cs-thread" aria-live="polite" use:follower.action tabindex="0" role="region" aria-label="Conversation">
    {#if !snap && !loadError}
      <p class="cs-empty">Loading the session…</p>
    {:else if messages.length === 0}
      <p class="cs-empty">No messages yet. Say what to build or change; it runs {repo ? `on a fresh checkout of ${repo}` : "in a new, empty project"}.</p>
    {/if}
    {#each messages as m (m.id)}
      {#if m.role === "event"}
        <p class="cs-event">{m.content}{#if m.at} · {when(m.at)}{/if}</p>
      {:else}
        <article class="cs-msg" class:user={m.role === "user"}>
          <div class="cs-msg-head"><span class="cs-msg-who">{m.role === "user" ? "You" : "EdgeCoder"}</span> <time>{when(m.at)}</time></div>
          {#if m.steps?.length}
            <ul class="cs-steps">
              {#each m.steps as st, i (i)}<li><span class="cs-tool">{st.tool}</span> {st.detail ?? ""}</li>{/each}
            </ul>
          {/if}
          <MarkdownRenderer source={m.content} />
          {#if m.role === "assistant"}<RanNote where={codeReplyWhere(m, true)} />{/if}
        </article>
      {/if}
    {/each}
    {#if snap?.running}
      <p class="cs-event working">{snap.running.text || "Working in the cloud…"}</p>
    {/if}
    <JumpToLatest visible={!follow.atBottom && messages.length > 0} unseen={follow.unseen} onJump={follower.jump} />
  </div>

  {#each snap?.pending ?? [] as p (p.callId)}
    <div class="cs-approval" role="group" aria-label="Approval for {p.tool}">
      <div class="cs-approval-text"><strong>{p.tool}</strong>{#if p.detail}<code>{p.detail}</code>{/if}</div>
      <button type="button" class="primary" onclick={() => void answer(p.callId, true)}>Allow</button>
      <button type="button" onclick={() => void answer(p.callId, false)}>Deny</button>
    </div>
  {/each}

  {#if loadError}<p class="cs-error" role="alert">{loadError}</p>{/if}
  {#if sendError}<p class="cs-error" role="alert">{sendError}</p>{/if}
  <!-- The cloud turn as a background task: its stop is the session's Stop. -->
  {#if snap}<BackgroundTasks list={snap.tasks ?? emptyTasks()} onStop={() => stop()} />{/if}
  <form class="cs-composer" onsubmit={(e) => { e.preventDefault(); void send(); }}>
    <label class="visually-hidden" for="cloud-session-input">Message the session</label>
    <textarea id="cloud-session-input" rows="2" bind:value={draft} placeholder="Message the session in the cloud…" onkeydown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); void send(); } }}></textarea>
    <button class="btn" type="submit" disabled={sending || !draft.trim()}>Send</button>
  </form>
</section>

<style>
  .cloud-session { display: flex; flex-direction: column; height: 100%; min-height: 0; }
  .cs-head { display: flex; gap: 10px; align-items: center; padding: 12px 18px; border-bottom: 0.5px solid var(--border); color: var(--text-secondary); }
  .cs-who { flex: 1; min-width: 0; }
  .cs-who h2 { font-size: 15px; margin: 0; color: var(--text-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .cs-sub { margin: 2px 0 0; font-size: 12px; color: var(--text-secondary); }
  .cs-chip { font-size: 10px; font-weight: 600; padding: 0 6px; border-radius: 999px; border: 0.5px solid var(--border-strong); }
  .cs-stop { display: inline-flex; align-items: center; gap: 4px; font-size: 12px; }
  .cs-branch { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 8px 18px; border-bottom: 0.5px solid var(--border); font-size: 12.5px; color: var(--text-secondary); }
  .cs-branch-text { flex: 1; min-width: 0; }
  .cs-branch-text code { font-size: 12px; color: var(--text-primary); }
  .cs-branch-actions { display: flex; gap: 6px; flex-wrap: wrap; }
  .cs-branch-actions button, .cs-approval button { padding: 4px 10px; border: 0.5px solid var(--border-strong); border-radius: 7px; background: var(--bg-base); color: var(--text-primary); font-size: 12px; cursor: pointer; white-space: nowrap; }
  .cs-branch-actions button.primary, .cs-approval button.primary { background: var(--accent); border-color: var(--accent); color: var(--on-accent); }
  .cs-branch-actions button:disabled { opacity: 0.6; cursor: default; }
  .cs-repo-form { display: flex; gap: 6px; }
  .cs-repo-form input { padding: 4px 8px; border: 0.5px solid var(--border-strong); border-radius: 7px; background: var(--bg-base); color: var(--text-primary); font-size: 12px; min-width: 160px; }
  .cs-note { margin: 6px 18px 0; font-size: 12px; color: var(--text-secondary); }
  .cs-note.bad { color: var(--danger); }
  .cs-thread { flex: 1; overflow-y: auto; padding: 12px 18px; max-width: 820px; width: 100%; margin: 0 auto; box-sizing: border-box; }
  .cs-msg { padding: 10px 0; border-bottom: 0.5px solid var(--border); font-size: 14px; }
  .cs-msg-head { font-size: 11px; color: var(--text-secondary); margin-bottom: 4px; }
  .cs-msg-who { font-weight: 700; text-transform: uppercase; letter-spacing: 0.4px; }
  .cs-msg.user .cs-msg-who { color: var(--accent); }
  .cs-steps { list-style: none; margin: 0 0 6px; padding: 0; font-size: 12px; color: var(--text-secondary); }
  .cs-tool { font-family: var(--font-mono); }
  .cs-event, .cs-empty { font-size: 12px; color: var(--text-secondary); margin: 6px 0; }
  .cs-approval { display: flex; align-items: center; gap: 8px; margin: 0 18px 8px; padding: 10px 12px; border: 0.5px solid var(--border); border-radius: 10px; background: var(--bg-surface); font-size: 12.5px; }
  .cs-approval-text { flex: 1; min-width: 0; display: flex; gap: 8px; overflow: hidden; }
  .cs-approval-text code { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .cs-error { color: var(--danger); font-size: 12px; margin: 0 18px; }
  .cs-composer { display: flex; gap: 8px; padding: 10px 18px; align-items: flex-end; max-width: 820px; width: 100%; margin: 0 auto; box-sizing: border-box; }
  .cs-composer textarea { flex: 1; resize: vertical; min-height: 40px; font: inherit; }
  .visually-hidden { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
</style>
