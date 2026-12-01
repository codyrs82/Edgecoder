<script lang="ts">
  // The "N running tasks" link above the message box (hidden at 0) and its "Background tasks"
  // sheet: one card per task with its kind, live elapsed time and cost, "View transcript" for a
  // helper agent, and a stop button (asks first unless it only drops a queued message).
  import { onDestroy } from "svelte";
  import { Bot, Clock, Cloud, Diamond, Globe, Square, SquareTerminal, X } from "@lucide/svelte";
  import Dialog from "./ui/Dialog.svelte";
  import {
    metaLine, runningCount, runningLabel, stopConfirm, tasksFor,
    type BackgroundTask, type TaskList, type TaskLogLine,
  } from "../lib/background-tasks";

  interface Props {
    list: TaskList;
    /** Stop a task (absent: the sheet shows no stop buttons). */
    onStop?: (t: BackgroundTask) => Promise<unknown> | void;
    /** A helper's transcript lines (absent: no "View transcript"). */
    loadTranscript?: (t: BackgroundTask) => Promise<TaskLogLine[]>;
  }
  let { list, onStop, loadTranscript }: Props = $props();

  const running = $derived(runningCount(list.tasks));
  let open = $state(false);
  let filter = $state<"running" | "finished">("running");
  let now = $state(Date.now());
  let confirming = $state<string | null>(null);
  let stopping = $state<Set<string>>(new Set());
  let viewing = $state<{ task: BackgroundTask; lines: TaskLogLine[] | null; error?: string } | null>(null);
  let timer: ReturnType<typeof setInterval> | null = null;

  const shown = $derived(tasksFor(list.tasks, filter));

  $effect(() => {
    if (open && !timer) timer = setInterval(() => (now = Date.now()), 1000);
    if (!open && timer) {
      clearInterval(timer);
      timer = null;
    }
  });
  onDestroy(() => {
    if (timer) clearInterval(timer);
  });

  function show() {
    now = Date.now();
    filter = running > 0 ? "running" : "finished";
    confirming = null;
    viewing = null;
    open = true;
  }

  async function stop(t: BackgroundTask) {
    confirming = null;
    if (!onStop) return;
    stopping = new Set([...stopping, t.id]);
    try {
      await onStop(t);
    } finally {
      const next = new Set(stopping);
      next.delete(t.id);
      stopping = next;
    }
  }

  function askStop(t: BackgroundTask) {
    if (stopConfirm(t)) confirming = t.id;
    else void stop(t);
  }

  async function view(t: BackgroundTask) {
    if (!loadTranscript) return;
    viewing = { task: t, lines: null };
    try {
      const lines = await loadTranscript(t);
      if (viewing?.task.id === t.id) viewing = { task: t, lines };
    } catch (err) {
      if (viewing?.task.id === t.id) viewing = { task: t, lines: [], error: (err as Error).message || "Couldn't load it." };
    }
  }

  const time = (at: number) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
</script>

{#if running > 0}
  <button type="button" class="tasks-link" onclick={show} aria-haspopup="dialog">{runningLabel(running)}</button>
{/if}

{#if open}
  <Dialog onClose={() => (open = false)} labelledby="bg-tasks-title" width="440px">
    <header class="head">
      <button type="button" class="icon-btn" aria-label="Close" onclick={() => (open = false)}><X size={16} /></button>
      <h2 id="bg-tasks-title">{viewing ? viewing.task.title : "Background tasks"}</h2>
    </header>
    {#if viewing}
      <div class="body">
        <button type="button" class="back" onclick={() => (viewing = null)}>‹ Back</button>
        {#if viewing.lines === null}
          <p class="muted">Loading…</p>
        {:else if viewing.error}
          <p class="muted">{viewing.error}</p>
        {:else if viewing.lines.length === 0}
          <p class="muted">Nothing yet.</p>
        {:else}
          <ol class="log">
            {#each viewing.lines as l, i (i)}
              <li><time>{time(l.at)}</time> {l.text}</li>
            {/each}
          </ol>
        {/if}
      </div>
    {:else}
      <div class="body">
        <label class="filter">
          <span class="sr-only">Show</span>
          <select bind:value={filter} aria-label="Show">
            <option value="running">Running</option>
            <option value="finished">Finished</option>
          </select>
        </label>
        {#if shown.length === 0}
          <p class="muted">{filter === "running" ? "Nothing running." : "Nothing finished yet."}</p>
        {:else}
          <ul class="cards">
            {#each shown as t (t.id)}
              <li class="card" data-kind={t.kind} data-state={t.state}>
                <span class="icon" aria-hidden="true">
                  {#if t.kind === "shell"}<SquareTerminal size={16} />
                  {:else if t.kind === "agent"}<Diamond size={16} />
                  {:else if t.kind === "web"}<Globe size={16} />
                  {:else if t.kind === "queued"}<Clock size={16} />
                  {:else if t.kind === "cloud"}<Cloud size={16} />
                  {:else}<Bot size={16} />{/if}
                </span>
                <div class="main">
                  <p class="title" title={t.title}>{t.title}</p>
                  <p class="meta">{metaLine(t, list.skewMs, now)}</p>
                  {#if t.transcript && loadTranscript}
                    <button type="button" class="link" onclick={() => view(t)}>View transcript</button>
                  {/if}
                  {#if confirming === t.id}
                    <p class="confirm">
                      {stopConfirm(t)}
                      <button type="button" class="btn btn--sm btn--danger" onclick={() => stop(t)}>Stop</button>
                      <button type="button" class="btn btn--sm" onclick={() => (confirming = null)}>Keep</button>
                    </p>
                  {/if}
                </div>
                {#if onStop && t.state === "running" && t.stop}
                  <button
                    type="button"
                    class="icon-btn stop"
                    aria-label={`Stop ${t.title}`}
                    title="Stop"
                    disabled={stopping.has(t.id)}
                    onclick={() => askStop(t)}
                  ><Square size={14} /></button>
                {/if}
              </li>
            {/each}
          </ul>
        {/if}
      </div>
    {/if}
  </Dialog>
{/if}

<style>
  .tasks-link {
    display: block;
    margin: 0 0 4px 4px;
    padding: 0;
    background: none;
    border: none;
    color: var(--accent, var(--link));
    font-size: var(--fs-xs);
    cursor: pointer;
  }
  .tasks-link:hover { text-decoration: underline; }
  .head {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 12px 14px 8px;
  }
  .head h2 {
    margin: 0;
    font-size: var(--fs-md, 15px);
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .body {
    padding: 0 14px 14px;
    overflow-y: auto;
  }
  .filter select {
    margin-bottom: 10px;
    padding: 3px 6px;
    background: var(--bg-base);
    color: var(--text-primary);
    border: 0.5px solid var(--border-control, var(--border));
    border-radius: var(--radius-sm);
    font: inherit;
    font-size: 12px;
  }
  .cards {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .card {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    padding: 10px 12px;
    border: 0.5px solid var(--border);
    border-radius: var(--radius-md);
    background: var(--bg-elevated, var(--bg-base));
  }
  .icon {
    flex: none;
    margin-top: 2px;
    color: var(--text-secondary);
  }
  .main {
    flex: 1;
    min-width: 0;
  }
  .title {
    margin: 0;
    font-size: 13px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .meta {
    margin: 2px 0 0;
    font-size: var(--fs-xs);
    color: var(--text-muted);
  }
  .card[data-state="failed"] .meta { color: var(--danger, var(--text-muted)); }
  .link,
  .back {
    margin-top: 4px;
    padding: 0;
    background: none;
    border: none;
    color: var(--accent, var(--link));
    font-size: var(--fs-xs);
    cursor: pointer;
  }
  .back { margin: 0 0 8px; }
  .confirm {
    display: flex;
    align-items: center;
    gap: 6px;
    margin: 6px 0 0;
    font-size: var(--fs-xs);
  }
  .icon-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 26px;
    height: 26px;
    padding: 0;
    background: none;
    border: none;
    border-radius: var(--radius-sm);
    color: var(--text-secondary);
    cursor: pointer;
  }
  .icon-btn:hover { background: var(--bg-hover, rgba(127, 127, 127, 0.12)); }
  .icon-btn:disabled { opacity: 0.5; cursor: default; }
  .stop { flex: none; }
  .muted {
    margin: 4px 0;
    font-size: 13px;
    color: var(--text-muted);
  }
  .log {
    list-style: none;
    margin: 0;
    padding: 0;
    font-family: var(--font-mono, monospace);
    font-size: var(--fs-xs);
    overflow-wrap: anywhere;
  }
  .log li { padding: 2px 0; }
  .log time { color: var(--text-muted); margin-right: 6px; }
  .sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip: rect(0 0 0 0);
  }
</style>
