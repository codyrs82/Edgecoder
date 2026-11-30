<script lang="ts">
  // Cloud failover hand-back (docs/cloud-workspaces.md): the bit continued in the cloud while this
  // Mac was away and pushed a branch. Pull fetches it and checks it out in the bit's folder, only on
  // a clean checkout; otherwise it says what's uncommitted and offers the branch on GitHub. Never
  // pulls on its own.
  import { open as openUrl } from "@tauri-apps/plugin-shell";
  import { Cloud } from "@lucide/svelte";
  import { botErrorText, dismissBotCloudBranch, pullBotCloudBranch } from "../lib/api";
  import type { Bot } from "../lib/bots";

  let { bot, onChange }: { bot: Bot; onChange?: (bot: Bot) => void } = $props();

  let busy = $state(false);
  let problem = $state<string | null>(null);
  let webUrl = $state<string | null>(null);

  const pending = $derived(bot.cloudBranch);
  const fallbackUrl = $derived(
    pending?.url ?? (pending && bot.repository && /^[\w.-]+\/[\w.-]+$/.test(bot.repository) ? `https://github.com/${bot.repository}/tree/${pending.branch}` : null),
  );

  async function pull() {
    if (!pending || busy) return;
    busy = true;
    problem = null;
    try {
      const r = await pullBotCloudBranch(bot.id);
      webUrl = r.url ?? fallbackUrl;
      if (r.ok) onChange?.(r.bot);
      else problem = r.message;
    } catch (err) {
      problem = botErrorText(err);
      webUrl = fallbackUrl;
    } finally {
      busy = false;
    }
  }

  async function notNow() {
    if (busy) return;
    busy = true;
    try {
      onChange?.(await dismissBotCloudBranch(bot.id));
    } catch (err) {
      problem = botErrorText(err);
    } finally {
      busy = false;
    }
  }

  function openOnGitHub() {
    const url = webUrl ?? fallbackUrl;
    if (url) void openUrl(url).catch(() => window.open(url, "_blank", "noopener"));
  }
</script>

{#if pending}
  <div class="cloud-ask" role="status" data-testid="cloud-branch-ask">
    <Cloud size={15} />
    <div class="text">
      <div class="title">Continued in the cloud: pull its branch?</div>
      <div class="detail"><code>{pending.branch}</code>{#if pending.number}&nbsp;· PR #{pending.number}{/if}</div>
      {#if problem}<div class="problem" role="alert">{problem}</div>{/if}
    </div>
    <div class="actions">
      {#if problem && (webUrl ?? fallbackUrl)}
        <button class="primary" onclick={openOnGitHub}>Open on GitHub</button>
        <button onclick={pull} disabled={busy}>Pull</button>
      {:else}
        <button class="primary" onclick={pull} disabled={busy}>{busy ? "Pulling…" : "Pull"}</button>
      {/if}
      <button onclick={notNow} disabled={busy}>Not now</button>
    </div>
  </div>
{/if}

<style>
  .cloud-ask {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    margin: 10px 20px 0;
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
  .detail code {
    font-size: 11.5px;
    word-break: break-all;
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
