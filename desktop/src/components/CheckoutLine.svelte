<script lang="ts">
  // Under the Code chat's project line: "421 commits behind origin/main · Update" when the checkout is
  // behind its remote branch (Update fast-forwards only, and says why when it can't), and "Restore
  // session changes" when the folder lost this chat's changes (src/apps/ide/checkout-freshness.ts,
  // session-checkpoints.ts). Each new message also checks, and updates when safe, on its own.
  import { ArrowDown, History, LoaderCircle } from "@lucide/svelte";
  import { getCheckout, getSessionCheckpoint, restoreSessionCheckpoint, updateCheckout, type CheckoutView, type SessionCheckpointView } from "../lib/api";
  import { notify } from "../lib/toast";

  interface Props {
    projectRoot: string;
    /** The chat whose checkpoints may be restored. */
    chatId?: string;
    /** Bump to check again (a turn ended, files changed). */
    refreshKey?: number;
    /** A turn is running: the buttons wait. */
    busy?: boolean;
    /** Files on disk changed (updated or restored). */
    onChanged?: () => void;
  }
  let { projectRoot, chatId, refreshKey = 0, busy = false, onChanged }: Props = $props();

  let co = $state<CheckoutView | null>(null);
  let ckpt = $state<SessionCheckpointView | null>(null);
  let working = $state<string | null>(null);

  const behind = $derived(co && co.git && co.base && co.behind > 0 ? co : null);
  const lost = $derived(ckpt?.missing.length ?? 0);

  async function load() {
    const root = projectRoot;
    const chat = chatId;
    try {
      const [c, k] = await Promise.all([getCheckout().catch(() => null), chat ? getSessionCheckpoint(chat).catch(() => null) : Promise.resolve(null)]);
      if (root !== projectRoot || chat !== chatId) return;
      co = c;
      ckpt = k;
    } catch {
      co = null;
      ckpt = null;
    }
  }

  $effect(() => {
    void projectRoot;
    void chatId;
    void refreshKey;
    void load();
  });

  async function update() {
    working = "Updating…";
    try {
      const r = await updateCheckout();
      co = r.state;
      notify(r.commits ? `Updated to ${r.base} (${r.commits.toLocaleString("en-US")} new commit${r.commits === 1 ? "" : "s"}).` : "Already up to date.", "success");
      onChanged?.();
    } catch (e) {
      notify((e as Error).message, "error");
      await load();
    } finally {
      working = null;
    }
  }

  async function restore() {
    if (!chatId) return;
    working = "Restoring…";
    try {
      const r = await restoreSessionCheckpoint(chatId);
      notify(`Restored ${r.restored.length} file${r.restored.length === 1 ? "" : "s"}.`, "success");
      onChanged?.();
    } catch (e) {
      notify((e as Error).message, "error");
    } finally {
      working = null;
      await load();
    }
  }
</script>

{#if behind || lost > 0}
  <div class="checkout-line" role="status">
    {#if behind}
      <span class="item" title={behind.fetchError ? `Couldn't fetch just now (${behind.fetchError}); from the last fetch` : `Compared with ${behind.base}`}>
        <ArrowDown size={12} aria-hidden="true" />{behind.behind.toLocaleString("en-US")} {behind.behind === 1 ? "commit" : "commits"} behind {behind.base}
      </span>
      <span class="sep" aria-hidden="true">·</span>
      <button class="link" type="button" disabled={busy || !!working || !!behind.blocker} title={behind.blocker ? `Can't update: ${behind.blocker}` : `Fast-forward to ${behind.base}`} onclick={() => void update()}>Update</button>
    {/if}
    {#if lost > 0}
      {#if behind}<span class="sep" aria-hidden="true">·</span>{/if}
      <button class="link" type="button" disabled={busy || !!working} title="{lost} {lost === 1 ? 'file' : 'files'} of this chat's changes are no longer in the folder" onclick={() => void restore()}>
        <History size={12} aria-hidden="true" />Restore session changes
      </button>
    {/if}
    {#if working}<span class="item" role="status"><LoaderCircle size={12} class="spin" /> {working}</span>{/if}
  </div>
{/if}

<style>
  .checkout-line {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px;
    padding: 2px 12px 4px;
    font-size: var(--fs-xs);
    color: var(--text-secondary);
  }
  .item {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    font-variant-numeric: tabular-nums;
  }
  .sep {
    color: var(--text-muted);
  }
  .link {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    padding: 0;
    border: none;
    background: none;
    color: var(--accent);
    font: inherit;
    cursor: pointer;
  }
  .link:hover:not(:disabled) {
    text-decoration: underline;
  }
  .link:disabled {
    color: var(--text-muted);
    cursor: default;
  }
</style>
