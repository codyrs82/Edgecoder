<script lang="ts">
  // Cloud workspaces hand-back for a Code chat (docs/cloud-workspaces.md, Phase 2): the chat
  // continued in the cloud while this Mac was away and pushed an edgecoder/cloud/* branch. Pull
  // fetches it and checks it out in the project folder, only on a clean checkout; otherwise it says
  // what's uncommitted and offers the branch on GitHub. Never pulls on its own.
  import { open as openUrl } from "@tauri-apps/plugin-shell";
  import { Cloud } from "@lucide/svelte";
  import { pullCodeCloudBranch } from "../lib/api";
  import { handbackLine, type CloudHandback } from "../lib/code-cloud";

  let { handback, projectRoot, onDone }: { handback: CloudHandback; projectRoot: string; onDone?: () => void } = $props();

  let busy = $state(false);
  let problem = $state<string | null>(null);
  let webUrl = $state<string | null>(null);
  const fallbackUrl = $derived(handback.repo && /^[\w.-]+\/[\w.-]+$/.test(handback.repo) ? `https://github.com/${handback.repo}/tree/${handback.branch}` : null);

  async function pull() {
    if (busy) return;
    busy = true;
    problem = null;
    try {
      const r = await pullCodeCloudBranch(projectRoot, handback.branch);
      webUrl = r.url ?? fallbackUrl;
      if (r.ok) onDone?.();
      else problem = r.message;
    } catch (err) {
      problem = err instanceof Error ? err.message : "Couldn't pull the branch.";
      webUrl = fallbackUrl;
    } finally {
      busy = false;
    }
  }

  function openOnGitHub() {
    const url = webUrl ?? fallbackUrl;
    if (url) void openUrl(url).catch(() => window.open(url, "_blank", "noopener"));
  }
</script>

<div class="cloud-ask" role="status" data-testid="code-cloud-ask">
  <Cloud size={15} />
  <div class="text">
    <div class="title">{handbackLine(handback)}</div>
    {#if problem}<div class="problem" role="alert">{problem}</div>{/if}
  </div>
  <div class="actions">
    {#if handback.commits > 0}
      {#if problem && (webUrl ?? fallbackUrl)}
        <button class="primary" onclick={openOnGitHub}>Open on GitHub</button>
        <button onclick={pull} disabled={busy}>Pull</button>
      {:else}
        <button class="primary" onclick={pull} disabled={busy}>{busy ? "Pulling…" : "Pull"}</button>
      {/if}
    {/if}
    <button onclick={() => onDone?.()} disabled={busy}>{handback.commits > 0 ? "Not now" : "OK"}</button>
  </div>
</div>

<style>
  .cloud-ask {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    margin: 0 0 8px;
    padding: 10px 12px;
    border: 0.5px solid var(--border);
    border-radius: 10px;
    background: var(--bg-surface);
    color: var(--text-secondary);
    font-size: 12.5px;
  }
  .text {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .title {
    color: var(--text-primary);
    font-weight: 600;
  }
  .problem {
    color: var(--text-primary);
    line-height: 1.45;
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    justify-content: flex-end;
  }
  .actions button {
    padding: 4px 10px;
    border: 0.5px solid var(--border-strong);
    border-radius: 7px;
    background: var(--bg-base);
    color: var(--text-primary);
    font-size: 12px;
    cursor: pointer;
    white-space: nowrap;
  }
  .actions button:hover:not(:disabled) {
    border-color: var(--text-secondary);
  }
  .actions button:disabled {
    opacity: 0.6;
    cursor: default;
  }
  .actions button.primary {
    background: var(--accent);
    border-color: var(--accent);
    color: var(--on-accent);
  }
</style>
