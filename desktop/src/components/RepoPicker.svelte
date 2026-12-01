<script lang="ts">
  // A bit's GitHub repository: picked from the repositories the account's GitHub connection can read
  // (GET /portal/api/code/cloud/repos, newest push first), searchable, with "Use owner/repo" for one
  // the connection can't list (a bit on this Mac can still use the Mac's own gh/git sign-in for it).
  // Not connected: one line and Connect GitHub (Settings > Integrations).
  import { onMount } from "svelte";
  import { LoaderCircle, Search, X } from "@lucide/svelte";
  import { listCloudRepos } from "../lib/api";
  import { cloudErrorText, normalizeRepo, type CloudRepo } from "../lib/cloud-sessions";

  interface Props {
    /** owner/repo, or "" for none. */
    value: string;
    onChange: (repo: string) => void;
    /** Settings > Integrations. */
    onConnectGitHub?: (() => void) | null;
    /** Shown under the list when the connection can't list repositories (a desktop bit can still use the Mac's gh). */
    fallbackNote?: string;
    disabled?: boolean;
  }
  let { value, onChange, onConnectGitHub = null, fallbackNote = "", disabled = false }: Props = $props();
  const uid = $props.id();

  let repos = $state<CloudRepo[] | null>(null);
  let problem = $state<{ text: string; code?: string } | null>(null);
  let filter = $state("");
  let open = $state(false);

  onMount(() => {
    listCloudRepos()
      .then((r) => (repos = r))
      .catch((err) => {
        repos = [];
        problem = { text: cloudErrorText(err), code: (err as { code?: string }).code };
      });
  });

  const typed = $derived(normalizeRepo(filter));
  const shown = $derived.by(() => {
    const q = filter.trim().toLowerCase();
    const list = repos ?? [];
    return (q ? list.filter((r) => r.fullName.toLowerCase().includes(q)) : list).slice(0, 50);
  });
  const notConnected = $derived(problem?.code === "no_token");

  function choose(repo: string) {
    onChange(repo);
    filter = "";
    open = false;
  }
</script>

<div class="rp" data-testid="repo-picker">
  {#if value && !open}
    <div class="rp-chosen">
      <span class="rp-name" data-testid="repo-chosen">{value}</span>
      <button type="button" class="small" onclick={() => (open = true)} {disabled}>Change</button>
      <button type="button" class="ghost small icon" aria-label="No repository" title="No repository" onclick={() => choose("")} {disabled}><X size={12} /></button>
    </div>
  {:else}
    <div class="rp-filter">
      <Search size={13} aria-hidden="true" />
      <input type="text" bind:value={filter} placeholder="Search your repositories, or type owner/repo" aria-label="Repository" spellcheck="false" autocomplete="off" {disabled} />
      {#if value}<button type="button" class="ghost small" onclick={() => { open = false; filter = ""; }}>Cancel</button>{/if}
    </div>
    {#if repos === null}
      <p class="rp-status" aria-live="polite"><LoaderCircle size={13} class="spin" /> Loading your repositories…</p>
    {:else}
      <ul class="rp-list" aria-label="Your repositories">
        {#if typed && !(repos ?? []).some((r) => r.fullName.toLowerCase() === typed.toLowerCase())}
          <li><button type="button" class="rp-item" onclick={() => choose(typed)} {disabled}>Use {typed}</button></li>
        {/if}
        {#each shown as r (r.fullName)}
          <li>
            <button type="button" class="rp-item" class:picked={value === r.fullName} aria-pressed={value === r.fullName} onclick={() => choose(r.fullName)} {disabled}>
              <span class="rp-name">{r.fullName}</span>{#if r.private}<span class="rp-tag">Private</span>{/if}
            </button>
          </li>
        {:else}
          {#if !typed && !problem && (repos ?? []).length}<li class="rp-status">No repository matches.</li>{/if}
        {/each}
      </ul>
    {/if}
  {/if}
  {#if problem}
    <div class="rp-note">
      <span role="status">{notConnected ? "GitHub isn't connected. Connect it to pick from your repositories." : problem.text}{fallbackNote ? ` ${fallbackNote}` : ""}</span>
      {#if notConnected && onConnectGitHub}<button type="button" class="small" onclick={onConnectGitHub}>Connect GitHub</button>{/if}
    </div>
  {/if}
</div>

<style>
  .rp {
    display: flex;
    flex-direction: column;
    gap: 6px;
    min-width: 0;
    width: 100%;
  }
  .rp-chosen,
  .rp-filter,
  .rp-note {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }
  .rp-filter {
    color: var(--text-muted);
  }
  .rp-filter input {
    flex: 1;
    min-width: 0;
  }
  .rp-name {
    font-family: var(--font-mono);
    font-size: var(--fs-xs);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .rp-chosen .rp-name {
    flex: 1;
    color: var(--text-primary);
  }
  .rp-list {
    list-style: none;
    margin: 0;
    padding: 0;
    max-height: 160px;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .rp-item {
    width: 100%;
    justify-content: flex-start;
    gap: 8px;
    border-color: transparent;
    background: none;
    font-weight: 400;
    font-family: var(--font-mono);
    font-size: var(--fs-xs);
  }
  .rp-item:hover:not(:disabled) {
    background: var(--bg-elevated);
  }
  .rp-item.picked {
    background: var(--bg-elevated);
    border-color: var(--accent);
  }
  .rp-tag {
    font-family: var(--font-sans, inherit);
    font-size: 10px;
    color: var(--text-secondary);
  }
  .rp-status,
  .rp-note {
    margin: 0;
    font-size: var(--fs-xs);
    color: var(--text-secondary);
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .rp-note span {
    flex: 1;
  }
</style>
