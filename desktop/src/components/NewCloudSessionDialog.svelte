<script lang="ts">
  // New session. Nobody picks a computer (owner, 2026-12-01; src/portal/run-routing.ts): a session
  // runs in the cloud, from a GitHub repository and branch or from an empty project (no repository:
  // choose one to push later) (docs/cloud-workspaces.md). Work that needs a folder on this computer
  // runs here, since this is the app you're using: "Open a folder instead" starts the usual coding
  // chat in one. The portal checks the account (verified, funded, GitHub connected,
  // no end-to-end encryption, budgets) and its refusal is shown as one line (cloudErrorText).
  import { onMount } from "svelte";
  import { LoaderCircle, Search } from "@lucide/svelte";
  import Dialog from "./ui/Dialog.svelte";
  import Select from "./ui/Select.svelte";
  import { listCloudBranches, listCloudRepos, machineCommandResult, machineSessionCommand, startCloudSession } from "../lib/api";
  import { CLOUD_SESSIONS_AGENT_ID, cloudErrorText, cloudStartBody, normalizeRepo, type CloudRepo } from "../lib/cloud-sessions";
  import { chatE2E, chatE2EAvailable } from "../lib/chat-e2e-app";
  import { sealedFirstMessage } from "../lib/session-e2e-sync";

  interface Props {
    onClose: () => void;
    /** Started: open it in the Code view. */
    onStarted: (s: { sessionId: string; repo: string | null; branch: string | null; title: string }) => void;
    /** "Open a folder instead": the usual new coding chat on this computer (a project is optional). */
    onThisMac?: () => void;
    /** Settings › Integrations (connect GitHub). */
    onConnectGitHub?: () => void;
  }
  let { onClose, onStarted, onThisMac, onConnectGitHub }: Props = $props();
  const uid = $props.id();

  const MODES = [
    { value: "ask", label: "Ask before changes" },
    { value: "auto-edits", label: "Accept edits" },
    { value: "plan", label: "Plan first" },
  ];

  let repos = $state<CloudRepo[] | null>(null);
  let reposError = $state<{ text: string; code?: string } | null>(null);
  let filter = $state("");
  let repo = $state("");
  let branches = $state<string[]>([]);
  let defaultBranch = $state<string | null>(null);
  let branch = $state("");
  let branchesFor = $state<string | null>(null);
  let text = $state("");
  let mode = $state("ask");
  let busy = $state(false);
  let error = $state<{ text: string; code?: string } | null>(null);
  let filterInput: HTMLInputElement | undefined = $state();

  const typed = $derived(normalizeRepo(filter));
  const shown = $derived.by(() => {
    const q = filter.trim().toLowerCase();
    const list = repos ?? [];
    return q ? list.filter((r) => r.fullName.toLowerCase().includes(q)) : list;
  });
  // No repository is a valid choice (an empty project); a typed one must be owner/repo.
  const canStart = $derived(!busy && (repo === "" || !!normalizeRepo(repo)));

  onMount(() => {
    listCloudRepos()
      .then((r) => (repos = r))
      .catch((err) => {
        repos = [];
        reposError = { text: cloudErrorText(err), code: (err as { code?: string }).code };
      });
  });

  async function pick(fullName: string, def: string | null = null) {
    repo = fullName;
    error = null;
    if (branchesFor === fullName) return;
    branchesFor = fullName;
    branches = def ? [def] : [];
    defaultBranch = def;
    branch = def ?? "";
    try {
      const r = await listCloudBranches(fullName);
      if (branchesFor !== fullName) return;
      defaultBranch = r.defaultBranch;
      branches = r.branches.length ? r.branches : r.defaultBranch ? [r.defaultBranch] : [];
      if (!branch || !branches.includes(branch)) branch = r.defaultBranch ?? branches[0] ?? "";
    } catch (err) {
      if (branchesFor !== fullName) return;
      const code = (err as { code?: string }).code;
      // A repository GitHub doesn't show: say so; otherwise the branch box stays free text.
      if (code === "unknown_repo" || code === "no_token") error = { text: cloudErrorText(err), code };
    }
  }

  /** An encrypted session started empty whose sealed first message didn't go yet (tried again, not started again). */
  let emptyStarted: { key: string; sessionId: string } | null = null;
  const startKey = (b: { repo?: string | null; branch?: string | null; mode?: string }) => JSON.stringify([b.repo ?? "", b.branch ?? "", b.mode ?? ""]);

  /** The sealed first message (and title) of an encrypted cloud session started empty. */
  async function sendSealedFirst(sessionId: string, first: string, title: string): Promise<{ sessionId: string }> {
    const sealed = await sealedFirstMessage(chatE2E, sessionId, first, title);
    if (!sealed) throw Object.assign(new Error("e2e_locked"), { code: "e2e_locked", message: "Approve this device for end-to-end encryption in Settings first." });
    await machineCommandResult(CLOUD_SESSIONS_AGENT_ID, "message", sealed.message);
    // Its name, sealed (the portal keeps none in the clear); the session still opens without it.
    if (sealed.title) await machineSessionCommand(CLOUD_SESSIONS_AGENT_ID, "settings", sealed.title).catch(() => undefined);
    return { sessionId };
  }

  async function start(e: SubmitEvent) {
    e.preventDefault();
    if (!canStart) return;
    busy = true;
    error = null;
    try {
      const body = cloudStartBody({ repo, branch, defaultBranch, text, mode });
      const title = text.trim().replace(/\s+/g, " ").slice(0, 80) || body.repo || "New session";
      const r = emptyStarted && emptyStarted.key === startKey(body) ? await sendSealedFirst(emptyStarted.sessionId, body.text ?? "", title) : await startCloudSession(body).catch(async (err) => {
        // End-to-end encrypted account: start it empty, then send the first message sealed (docs/chat-e2e.md).
        if ((err as { code?: string })?.code !== "e2e_first_message" || !body.text || !chatE2EAvailable()) throw err;
        const { text: first, ...empty } = body;
        const started = await startCloudSession(empty);
        // Kept so that trying again sends to this session instead of starting another.
        emptyStarted = { key: startKey(body), sessionId: started.sessionId };
        return sendSealedFirst(started.sessionId, first!, title);
      });
      emptyStarted = null;
      onStarted({ sessionId: r.sessionId, repo: body.repo ?? null, branch: body.branch ?? null, title });
    } catch (err) {
      error = { text: cloudErrorText(err), code: (err as { code?: string }).code };
    } finally {
      busy = false;
    }
  }

  const githubProblem = (e: { code?: string } | null) => e?.code === "no_token";
</script>

<Dialog labelledby="{uid}-title" width="560px" {onClose} initialFocus={() => filterInput}>
  <form class="sp ncs" onsubmit={start}>
    <h1 id="{uid}-title">New session</h1>

    <p class="sp-muted where" data-testid="new-session-where">Runs in the cloud. Uses this computer when it needs a folder here.</p>

    <div class="sp-group">
      <div class="sp-card">
        <div class="sp-row stack">
          <span class="sp-text"><span class="sp-title" id="{uid}-repos">Repository</span></span>
          <div class="filter">
            <Search size={13} aria-hidden="true" />
            <input type="text" bind:this={filterInput} bind:value={filter} placeholder="Search, or type owner/repo" aria-label="Search your repositories" spellcheck="false" autocomplete="off" disabled={busy} />
          </div>
          {#if repos === null}
            <p class="sp-muted status" aria-live="polite"><LoaderCircle size={13} class="spin" /> Loading your repositories…</p>
          {:else}
            <ul class="repo-list" aria-labelledby="{uid}-repos">
              <li><button type="button" class="repo" class:picked={repo === ""} aria-pressed={repo === ""} disabled={busy} onclick={() => { repo = ""; branchesFor = null; branches = []; defaultBranch = null; branch = ""; error = null; }}><span class="repo-name">No repo</span><span class="repo-tag">Empty project · choose a repo to push later</span></button></li>
              {#if typed && !(repos ?? []).some((r) => r.fullName.toLowerCase() === typed.toLowerCase())}
                <li><button type="button" class="repo" class:picked={repo === typed} aria-pressed={repo === typed} disabled={busy} onclick={() => void pick(typed)}>{typed}</button></li>
              {/if}
              {#each shown as r (r.fullName)}
                <li>
                  <button type="button" class="repo" class:picked={repo === r.fullName} aria-pressed={repo === r.fullName} disabled={busy} onclick={() => void pick(r.fullName, r.defaultBranch)}>
                    <span class="repo-name">{r.fullName}</span>{#if r.private}<span class="repo-tag">Private</span>{/if}
                  </button>
                </li>
              {:else}
                {#if !typed && !reposError}<li class="sp-muted">No repository matches.</li>{/if}
              {/each}
            </ul>
            {#if reposError}
              <div class="sp-row inline-note">
                <span class="sp-desc" role="status">{reposError.text}</span>
                {#if githubProblem(reposError) && onConnectGitHub}<button type="button" onclick={onConnectGitHub}>Connect GitHub</button>{/if}
              </div>
            {/if}
          {/if}
        </div>
        <label class="sp-row">
          <span class="sp-text"><span class="sp-title">Branch</span><span class="sp-desc">It starts from this branch; its changes go to a new edgecoder/cloud/… branch.</span></span>
          {#if branches.length > 1}
            <Select bind:value={branch} ariaLabel="Branch" class="ui-select--sm" options={branches.map((b) => ({ value: b, label: b === defaultBranch ? `${b} (default)` : b }))} />
          {:else}
            <input type="text" bind:value={branch} placeholder={defaultBranch ?? "the default branch"} maxlength="255" spellcheck="false" autocomplete="off" aria-label="Branch" disabled={busy || !repo} />
          {/if}
        </label>
        <label class="sp-row stack">
          <span class="sp-text"><span class="sp-title">First message</span><span class="sp-desc">Optional. What to build or change.</span></span>
          <textarea rows="3" bind:value={text} maxlength="32000" placeholder="Fix the failing tests in the API" disabled={busy}></textarea>
        </label>
        <div class="sp-row">
          <span class="sp-text"><span class="sp-title">Permissions</span></span>
          <Select bind:value={mode} ariaLabel="Permissions" class="ui-select--sm" options={MODES} />
        </div>
      </div>
    </div>
    {#if busy}
      <p class="status" aria-live="polite"><LoaderCircle size={14} class="spin" /> Starting…</p>
    {:else if error}
      <div class="status err-row">
        <p class="sp-err" role="alert">{error.text}</p>
        {#if githubProblem(error) && onConnectGitHub}<button type="button" onclick={onConnectGitHub}>Connect GitHub</button>{/if}
      </div>
    {/if}

    <div class="actions">
      {#if onThisMac}<button type="button" class="ghost folder" onclick={onThisMac} disabled={busy}>Open a folder instead</button>{/if}
      <button type="button" class="ghost" onclick={onClose} disabled={busy}>Cancel</button>
      <button type="submit" class="primary" disabled={!canStart}>Start</button>
    </div>
  </form>
</Dialog>

<style>
  .ncs {
    padding: 28px 28px 24px;
    gap: 20px;
  }
  .ncs input[type="text"] {
    min-width: 0;
    width: 220px;
    max-width: 100%;
  }
  .ncs .filter input[type="text"] {
    flex: 1;
    width: auto;
  }
  .ncs textarea {
    width: 100%;
    box-sizing: border-box;
    resize: vertical;
    font: inherit;
    font-size: var(--fs-sm);
  }
  .filter {
    display: flex;
    align-items: center;
    gap: 6px;
    color: var(--text-muted);
  }
  .repo-list {
    list-style: none;
    margin: 0;
    padding: 0;
    max-height: 180px;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .ncs .repo {
    width: 100%;
    justify-content: flex-start;
    gap: 8px;
    border-color: transparent;
    background: none;
    font-weight: 400;
    font-family: var(--font-mono);
    font-size: var(--fs-xs);
  }
  .ncs .repo:hover:not(:disabled) {
    border-color: transparent;
    background: var(--bg-elevated);
  }
  .ncs .repo.picked {
    background: var(--bg-elevated);
    border-color: var(--accent);
  }
  .repo-name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .repo-tag {
    font-family: var(--font-sans, inherit);
    font-size: 10px;
    color: var(--text-secondary);
  }
  .inline-note {
    padding: 0;
  }
  .status {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 0;
    font-size: var(--fs-sm);
    color: var(--text-secondary);
    overflow-wrap: anywhere;
  }
  .err-row p {
    margin: 0;
    flex: 1;
  }
  .actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
  }
  .actions .folder {
    margin-right: auto;
  }
  .where {
    margin: 0;
    font-size: var(--fs-sm);
  }
</style>
