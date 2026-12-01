<script lang="ts">
  // New session: where it runs. "This Mac" is the usual coding chat (a project is optional); "In the
  // cloud" runs on EdgeCoder's servers, from a GitHub repository and branch or from an empty project
  // (no repository: choose one to push later), no Mac needed
  // (docs/cloud-workspaces.md). The portal checks the account (verified, funded, GitHub connected,
  // no end-to-end encryption, budgets) and its refusal is shown as one line (cloudErrorText).
  import { onMount } from "svelte";
  import { LoaderCircle, Search } from "@lucide/svelte";
  import Dialog from "./ui/Dialog.svelte";
  import Select from "./ui/Select.svelte";
  import { listCloudBranches, listCloudRepos, startCloudSession } from "../lib/api";
  import { cloudErrorText, cloudStartBody, normalizeRepo, type CloudRepo } from "../lib/cloud-sessions";

  interface Props {
    onClose: () => void;
    /** Started: open it in the Code view. */
    onStarted: (s: { sessionId: string; repo: string | null; branch: string | null; title: string }) => void;
    /** "This Mac": the usual new coding chat (a project is optional). */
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

  let where = $state<"cloud" | "mac">("cloud");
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

  async function start(e: SubmitEvent) {
    e.preventDefault();
    if (where === "mac") {
      onThisMac?.();
      return;
    }
    if (!canStart) return;
    busy = true;
    error = null;
    try {
      const body = cloudStartBody({ repo, branch, defaultBranch, text, mode });
      const r = await startCloudSession(body);
      onStarted({ sessionId: r.sessionId, repo: body.repo ?? null, branch: body.branch ?? null, title: text.trim().replace(/\s+/g, " ").slice(0, 80) || body.repo || "New session" });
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

    <div class="sp-group">
      <div class="sp-group-title" id="{uid}-where">Where it runs</div>
      <div class="sources" role="radiogroup" aria-labelledby="{uid}-where">
        <label class="source" class:checked={where === "mac"}>
          <input type="radio" name="{uid}-where" value="mac" bind:group={where} disabled={busy} />
          <span class="source-label">This Mac</span>
          <span class="source-desc">A folder on this Mac, or none yet</span>
        </label>
        <label class="source" class:checked={where === "cloud"}>
          <input type="radio" name="{uid}-where" value="cloud" bind:group={where} disabled={busy} />
          <span class="source-label">In the cloud</span>
          <span class="source-desc">A GitHub repository or none, no Mac needed</span>
        </label>
      </div>
    </div>

    {#if where === "cloud"}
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
    {/if}

    {#if busy}
      <p class="status" aria-live="polite"><LoaderCircle size={14} class="spin" /> Starting in the cloud…</p>
    {:else if error}
      <div class="status err-row">
        <p class="sp-err" role="alert">{error.text}</p>
        {#if githubProblem(error) && onConnectGitHub}<button type="button" onclick={onConnectGitHub}>Connect GitHub</button>{/if}
      </div>
    {/if}

    <div class="actions">
      <button type="button" class="ghost" onclick={onClose} disabled={busy}>Cancel</button>
      {#if where === "mac"}
        <button type="submit" class="primary">Start on this Mac</button>
      {:else}
        <button type="submit" class="primary" disabled={!canStart}>Start in the cloud</button>
      {/if}
    </div>
  </form>
</Dialog>

<style>
  .ncs {
    padding: 28px 28px 24px;
    gap: 20px;
  }
  .sources {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
    gap: 8px;
  }
  .source {
    position: relative;
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 10px 12px;
    border: 0.5px solid var(--border-strong);
    border-radius: var(--radius-lg);
    background: var(--bg-surface);
    cursor: pointer;
  }
  .source.checked {
    border-color: var(--accent);
    box-shadow: inset 0 0 0 1px var(--accent);
  }
  .source:focus-within {
    outline: 2px solid var(--focus-ring);
    outline-offset: 2px;
  }
  .source input {
    position: absolute;
    opacity: 0;
    pointer-events: none;
  }
  .source-label {
    font-size: var(--fs-sm);
    font-weight: 500;
    color: var(--text-primary);
  }
  .source-desc {
    font-size: var(--fs-xs);
    color: var(--text-secondary);
    line-height: var(--lh-tight);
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
</style>
