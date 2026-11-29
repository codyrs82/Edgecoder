<script lang="ts">
  // One row of an inbox-style list (the bits): a large round avatar, "Name · role", a one-line
  // preview of its latest news, and the time on the right. The whole row is one button.
  import type { Snippet } from "svelte";

  interface Props {
    name: string;
    role?: string;
    preview: string;
    /** Short time ("2:52 PM", "Yesterday"); omitted when there is nothing to date. */
    time?: string;
    /** Full date for the time's tooltip. */
    timeTitle?: string;
    active?: boolean;
    /** The preview needs attention (approval, budget, stuck). */
    warn?: boolean;
    /** Extra class on the preview line (tests and callers find it by this). */
    previewClass?: string;
    /** The row's tooltip. */
    tip?: string;
    /** Something small before the preview text (a "Cloud" tag). */
    tag?: Snippet;
    avatar: Snippet;
    onclick: () => void;
  }
  let { name, role, preview, time, timeTitle, active = false, warn = false, previewClass = "", tip, tag, avatar, onclick }: Props = $props();
</script>

<button class="inbox-row bot-row" class:active type="button" aria-current={active ? "true" : undefined} title={tip} {onclick}>
  <span class="avatar">{@render avatar()}</span>
  <span class="text">
    <span class="top">
      <span class="name bot-name">{name}{#if role}<span class="role bot-role">{"\u00a0· "}{role}</span>{/if}</span>
      {#if time}<span class="time" title={timeTitle}>{time}</span>{/if}
    </span>
    <span class="preview {previewClass}" class:warn>{#if tag}{@render tag()} {/if}{preview}</span>
  </span>
</button>

<style>
  .inbox-row {
    display: flex;
    align-items: center;
    gap: 12px;
    width: 100%;
    min-width: 0;
    min-height: 56px;
    padding: 8px 10px;
    border: none;
    border-radius: 14px;
    background: none;
    color: var(--text-primary);
    font: inherit;
    text-align: left;
    cursor: pointer;
    transition: background-color 0.12s;
  }
  .inbox-row:hover {
    background: var(--bg-surface);
  }
  .inbox-row.active {
    background: var(--bg-elevated);
  }
  .avatar {
    display: inline-flex;
    flex: none;
  }
  .text {
    display: flex;
    flex-direction: column;
    gap: 2px;
    flex: 1;
    min-width: 0;
  }
  .top {
    display: flex;
    align-items: baseline;
    gap: 8px;
    min-width: 0;
  }
  .name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: var(--fs-base);
    font-weight: 500;
  }
  .role {
    color: var(--text-secondary);
    font-weight: 400;
  }
  .time {
    flex: none;
    color: var(--text-secondary);
    font-size: var(--fs-2xs);
    font-variant-numeric: tabular-nums;
  }
  .preview {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--text-secondary);
    font-size: var(--fs-xs);
  }
  .preview.warn {
    color: var(--yellow);
  }
</style>
