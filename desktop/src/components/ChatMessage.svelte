<script lang="ts">
  import MarkdownRenderer from "./MarkdownRenderer.svelte";
  import StreamingIndicator from "./StreamingIndicator.svelte";
  import ToolCallBlock from "./ToolCallBlock.svelte";
  import CostCheckCard from "./CostCheckCard.svelte";
  import DiffBlock from "./DiffBlock.svelte";
  import PlanBlock from "./PlanBlock.svelte";
  import ChangesCard from "./ChangesCard.svelte";
  import NetworkTaskCard from "./NetworkTaskCard.svelte";
  import WebSources from "./WebSources.svelte";
  import { splitStoredSources, type WebUsage } from "../lib/web-tool";
  import type { StreamProgress } from "../lib/api";
  import { usageText } from "../lib/compute-choice";
  import { servedBreakdown, servedLine, type CallUsage } from "../lib/served";
  import type { ToolEvent } from "../lib/types";
  import type { RanWhere } from "../lib/ran-note";
  import RanNote from "./RanNote.svelte";
  import ActivityLine from "./sleek/ActivityLine.svelte";
  import type { ToolStep } from "../lib/tool-groups";
  import { replyWork, workLine } from "../lib/reply-work";
  import { Copy, Check } from "@lucide/svelte";
  import { FAILURE_LINE, failureDetail, failureKind, splitModelError } from "../lib/failures";
  import { neededCSatsIn, requestBuy, suggestedTopUpSats } from "../lib/buy-csats";
  import { FRONTIER_KEYS_SECTION, modelUnavailable, requestSettings, unavailableLine } from "../lib/model-unavailable";
  import { fallbackChoice, fallbackModel, isHostGlitch, isNoCapacity, loadFallbackModel } from "../lib/capacity-fallback";

  interface Props {
    role: "user" | "assistant";
    content: string;
    streaming?: boolean;
    streamProgress?: StreamProgress;
    onOpenInEditor?: (code: string, language: string) => void;
    toolEvents?: ToolEvent[];
    onToolApproval?: (id: string, approved: boolean) => void;
    /** "Always allow" on an approval card: approve and keep the call's rule for the project. */
    onToolAlways?: (id: string) => void;
    /** "Allow for the rest of this run" on a web-page guard ask (this computer only, never the phone). */
    onToolForRun?: (id: string) => void;
    /** "Allow for this session" on an approval card: approve and let later calls of its kind run this session. */
    onToolSession?: (id: string) => void;
    /** Agent turn checkpoint and the files it wrote: shows the review / undo card. */
    turnId?: string;
    changedFiles?: string[];
    onFilesReverted?: () => void;
    onOpenPath?: (path: string) => void;
    networkTaskId?: string;
    onPreview?: (path: string) => void;
    /** What the reply cost and where it ran. */
    usage?: { cSats: number; where?: string; calls?: CallUsage[] };
    /** The web tool's searches and pages for this reply, with the numbered sources it cites. */
    web?: WebUsage;
    /** The user's message asked for sources: the reply's sources start open (otherwise behind "Sources"). */
    sourcesAsked?: boolean;
    /** While streaming: what the web tool is doing ("Searching the web…"). */
    activity?: string;
    /** A quiet note under the reply ("Web search needs cSats", once per chat). */
    notice?: string;
    /**
     * A paid reply's cost check (CostCheckCard): Keep going, Switch (with the suggested model) or
     * Stop. Without it the card answers through onToolApproval (Keep going / Stop only).
     */
    onCostChoice?: (id: string, choice: "continue" | "switch" | "stop", suggest?: { id: string; name: string }) => void;
    /** While streaming: the reply's cost notes ("Skipped re-reading 3 unchanged files · ~90K tokens saved"). */
    costNotes?: string[];
    /** The chat's chosen model (names a frontier model in "isn't available"). */
    model?: string;
    /** The chosen model can't run: switch to Auto and send the message again. */
    onUseAuto?: () => void;
    /**
     * The chosen network model had no capacity: send the message again on this compute choice (the
     * default cloud model) for that turn only. Offered as "Try with <model>" (lib/capacity-fallback.ts).
     */
    onTryFallback?: (choice: string) => void;
    /** A frontier model with no key here (default: open Settings at the frontier keys). */
    onAddKey?: () => void;
    /** How long the turn took ("Worked for 2m 10s" on its work line). */
    workedMs?: number;
    /** Where the reply ran (lib/ran-note.ts): a muted "Ran on Desktop" / "Ran in the cloud" under it. */
    ranWhere?: RanWhere;
  }
  /** The footer's tooltip: each model call (machine, hardware, region, timings, cost). */
  function usageTitle(u: { cSats: number; where?: string; calls?: CallUsage[] }): string {
    return u.calls?.length ? `Where this reply ran:\n${servedBreakdown(u.calls)}` : "Where this reply ran and what it cost";
  }

  let { role, content, streaming = false, streamProgress, onOpenInEditor, toolEvents, onToolApproval, onToolAlways, onToolForRun, onToolSession, turnId, changedFiles, onFilesReverted, onOpenPath, networkTaskId, onPreview, usage, web, sourcesAsked = false, activity, notice, onCostChoice, costNotes, model, onUseAuto, onTryFallback, onAddKey, workedMs, ranWhere }: Props = $props();

  /** The reply's work (notes and tool calls) folded into one line, and its final answer (reply-work.ts). */
  let work = $derived(role === "assistant" ? replyWork(content, toolEvents, streaming) : null);
  // A reply saved by the portal (web chat, cloud bit) keeps its sources after the text: hidden here too.
  let stored = $derived(role === "assistant" && !streaming ? splitStoredSources(work ? work.answer : content) : null);
  let answer = $derived(stored ? stored.text : work ? work.answer : content);
  let webShown = $derived(web ?? (stored?.sources.length ? { searches: 0, pages: 0, cSats: 0, sources: stored.sources } : undefined));
  let workOpen = $state(false);
  let workText = $derived(work ? workLine(work, streaming, workedMs) : "");
  /** A failed reply: its text, and the error as one compact notice (with Buy cSats when it's money). */
  let failed = $derived(role === "assistant" && !streaming ? splitModelError(answer) : { text: answer, error: undefined });
  let failure = $derived(failed.error ? failureKind(failed.error) : null);
  /** The chosen model can't run here (no key, no machine serves it): its own card with the fixes. */
  let unavailable = $derived(failed.error ? modelUnavailable(failed.error, model) : null);
  /** No capacity for the chosen network model: "Try with <fallback>" on that turn. */
  let noCapacity = $derived(!!failed.error && (isNoCapacity(failed.error) || isHostGlitch(failed.error)));
  let tryChoice = $derived(noCapacity && onTryFallback ? fallbackChoice(model, $fallbackModel) : undefined);
  $effect(() => {
    if (noCapacity && onTryFallback) void loadFallbackModel();
  });
  function buy() {
    requestBuy({ amountSats: suggestedTopUpSats({ stepCSats: neededCSatsIn(failed.error) }), returnTo: "the chat" });
  }

  const uid = `work-${Math.random().toString(36).slice(2, 8)}`;
  let copied = $state(false);
  function copyReply() {
    void navigator.clipboard?.writeText(answer.trim() ? answer.trim() : content).then(() => {
      copied = true;
      setTimeout(() => (copied = false), 1500);
    }).catch(() => {});
  }
</script>

{#snippet stepRow(step: ToolStep)}
  {@const evt = step.call}
  <ToolCallBlock
    id={evt.id ?? ""}
    tool={evt.tool ?? "unknown"}
    args={evt.args ?? {}}
    requiresApproval={evt.requires_approval ?? false}
    result={evt.result}
    error={evt.error}
    status={step.status}
    shell={step.shell}
    onApprove={(id) => onToolApproval?.(id, true)}
    onReject={(id) => onToolApproval?.(id, false)}
    allowRule={evt.allow_rule}
    allowRules={evt.allow_rules}
    onAlways={onToolAlways}
    webGuard={evt.web_guard === true}
    runsEdited={evt.runs_edited}
    onForRun={onToolForRun}
    allowSession={evt.allow_session}
    sessionAllowed={evt.session_allowed}
    onSession={onToolSession}
  />
{/snippet}

<div class="message {role}">
  {#if role === "user"}
    <div class="bubble user-bubble" data-quotable>{content}</div>
  {:else}
    <div class="bubble assistant-bubble">
      {#if work && (work.entries.length > 0 || work.shown.length > 0)}
        <!-- Like Claude Code's transcript: the notes and calls before the answer fold into one work
             line (the newest step under it while running); edits, failures, approval cards, plans,
             diffs and cost checks stay out on their own. -->
        <div class="tool-events">
          {#if work.entries.length > 0}
            <div class="tool-group work">
              <ActivityLine text={workText} kind="steps" expanded={workOpen} controls="{uid}-steps" onToggle={() => (workOpen = !workOpen)} />
              {#if streaming && !workOpen && work.latest}
                <div class="work-latest" role="status" aria-live="polite" aria-atomic="true" data-testid="work-latest">{work.latest}</div>
              {/if}
              {#if workOpen}
                <div class="tool-group-steps" id="{uid}-steps">
                  {#each work.entries as entry (entry.key)}
                    {#if entry.kind === "note"}
                      <div class="work-note"><MarkdownRenderer source={entry.text} /></div>
                    {:else}
                      {@render stepRow(entry.step)}
                    {/if}
                  {/each}
                </div>
              {/if}
            </div>
          {/if}
          {#each work.shown as item (item.key)}
            {#if item.kind === "group"}
              {#each item.steps as step (step.key)}{@render stepRow(step)}{/each}
            {:else if item.kind === "step"}
              {@render stepRow(item.step)}
            {:else if item.event.type === "tool_call"}
              {@const evt = item.event}
              <CostCheckCard
                id={evt.id ?? ""}
                args={evt.args ?? {}}
                pending={streaming && evt.approval_status === "pending" && !evt.result}
                result={evt.result}
                canSwitch={!!onCostChoice}
                onChoice={onCostChoice ?? ((id, choice) => onToolApproval?.(id, choice !== "stop"))}
              />
            {:else if item.event.type === "diff"}
              <DiffBlock
                id={item.event.id ?? ""}
                file={item.event.file ?? "unknown"}
                hunks={item.event.hunks ?? []}
                status="accepted"
              />
            {:else if item.event.type === "plan"}
              <PlanBlock
                steps={(item.event.steps ?? []).map(s => ({ ...s, status: s.status as "pending" | "in_progress" | "completed" | "failed" }))}
                planStatus={(item.event.plan_status ?? "proposed") as "proposed" | "approved" | "executing"}
              />
            {/if}
          {/each}
        </div>
      {/if}
      <!-- data-quotable: selected text here can be added to the chat as a quote (QuoteSelection). -->
      {#if failed.text.trim() || !failed.error}
        <div data-quotable><MarkdownRenderer source={failed.text} {onOpenInEditor} /></div>
      {/if}
      {#if failed.error && unavailable}
        <div class="reply-failure" role="note" data-testid="model-unavailable" title={failed.error}>
          <span class="rf-text"><span class="rf-title">{unavailableLine(unavailable)}</span></span>
          {#if tryChoice}<button type="button" class="rf-buy" data-testid="try-fallback" onclick={() => onTryFallback?.(tryChoice!)}>Try with {tryChoice.slice(8)}</button>{/if}
          {#if onUseAuto}<button type="button" class="rf-buy" onclick={onUseAuto}>Use Auto</button>{/if}
          {#if unavailable.frontier}<button type="button" class="rf-buy" onclick={() => (onAddKey ? onAddKey() : requestSettings(FRONTIER_KEYS_SECTION))}>Add key</button>{/if}
        </div>
      {:else if failed.error && failure}
        <!-- One compact notice instead of a raw error bubble; money problems lead to Buy cSats. -->
        <div class="reply-failure" role="note" data-testid="reply-failure" title={failed.error}>
          <span class="rf-text"><span class="rf-title">{FAILURE_LINE[failure]}</span>{#if failure === "csats" || failure === "class" || failure === "other"}{" "}<span class="rf-detail">· {failureDetail(failed.error)}</span>{/if}</span>
          {#if failure === "csats"}<button type="button" class="rf-buy" onclick={buy}>Buy cSats</button>{/if}
          {#if tryChoice}<button type="button" class="rf-buy" data-testid="try-fallback" onclick={() => onTryFallback?.(tryChoice!)}>Try with {tryChoice.slice(8)}</button>{/if}
        </div>
      {/if}
      {#if networkTaskId}
        <NetworkTaskCard taskId={networkTaskId} />
      {/if}
      {#if turnId && changedFiles && changedFiles.length > 0 && !streaming}
        <ChangesCard {turnId} files={changedFiles} onReverted={onFilesReverted} {onOpenPath} {onPreview} />
      {/if}
      {#if webShown && !streaming}
        <WebSources web={webShown} text={failed.text} open={sourcesAsked} />
      {/if}
      {#if notice && !streaming}
        <div class="reply-notice" role="note">{notice}</div>
      {/if}
      {#if streaming && costNotes?.length}
        {#each costNotes as n, i (i)}<div class="reply-notice" role="note">{n}</div>{/each}
      {/if}
      {#if streaming && activity}
        <div class="web-activity" role="status">{activity}</div>
      {/if}
      {#if streaming}
        <StreamingIndicator progress={streamProgress} />
      {/if}
      {#if !streaming && content.trim()}
        <div class="reply-footer">
          <button type="button" class="icon-btn icon-btn--sm" title={copied ? "Copied" : "Copy reply"} aria-label={copied ? "Copied" : "Copy reply"} onclick={copyReply}>
            {#if copied}<Check size={14} />{:else}<Copy size={14} />{/if}
          </button>
          {#if usage && usageText(usage)}
            <span class="reply-usage" title={usageTitle(usage)}>{servedLine(usage.calls) ?? usageText(usage)}</span>
          {/if}
        </div>
      {:else if usage && !streaming && usageText(usage)}
        <div class="reply-footer"><span class="reply-usage" title={usageTitle(usage)}>{servedLine(usage.calls) ?? usageText(usage)}</span></div>
      {/if}
      {#if ranWhere && !streaming}<RanNote where={ranWhere} />{/if}
    </div>
  {/if}
</div>

<style>
  .web-activity { margin-top: 6px; font-size: var(--fs-sm); color: var(--text-secondary); }
  .reply-notice { margin-top: 6px; font-size: var(--fs-xs); color: var(--text-muted); white-space: pre-line; }
  .reply-failure { display: flex; align-items: center; gap: 10px; margin-top: 4px; padding: 6px 10px; border-radius: 8px; background: var(--bg-surface); font-size: 12.5px; color: var(--text-secondary); }
  .rf-text { flex: 1; min-width: 0; }
  .rf-title { color: var(--text-primary); font-weight: 500; }
  .rf-buy { flex-shrink: 0; border: 1px solid var(--accent); background: var(--accent); color: var(--on-accent); border-radius: 6px; padding: 3px 10px; font-size: 12px; font-weight: 600; cursor: pointer; }
  .message {
    display: flex;
    min-width: 0;
  }
  .message.user {
    justify-content: flex-end;
  }
  .bubble {
    min-width: 0;
  }
  /* The user's turn: a compact bubble on the right. */
  .user-bubble {
    max-width: min(80%, 560px);
    padding: 10px 16px;
    border-radius: 20px;
    background: var(--bg-elevated);
    color: var(--text-primary);
    font-size: var(--prose-size, var(--fs-md));
    line-height: 1.5;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  /* The reply: full-width prose, no box. */
  .assistant-bubble {
    width: 100%;
    color: var(--text-primary);
  }
  .tool-events {
    margin: 0 0 10px -6px;
  }
  /* A group's summary line sits in the list like a step row (same height and inset). */
  .tool-group :global(.activity-line) {
    margin: 0;
    padding: 3px 6px;
    border-radius: var(--radius-sm);
  }
  .tool-group-steps {
    margin-left: 12px;
    padding-left: 6px;
    border-left: 1px solid var(--border);
  }
  /* The running reply's newest step: one muted line under the work line, replaced as it goes. */
  .work-latest {
    margin: 0 0 2px 29px;
    font-size: var(--fs-xs);
    color: var(--text-muted);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  /* The model's notes between steps: small and quiet inside the opened work. */
  .work-note {
    --prose-size: var(--fs-sm);
    margin: 4px 6px;
    color: var(--text-secondary);
  }
  .work-note :global(.markdown) {
    color: inherit;
  }
  .reply-footer {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 10px 0 0 -6px;
  }
  .reply-footer .icon-btn {
    border-radius: 999px;
    color: var(--text-muted);
  }
  .reply-footer .icon-btn:hover {
    color: var(--text-primary);
  }
  .reply-usage {
    font-size: var(--fs-xs);
    color: var(--text-muted);
  }
</style>
