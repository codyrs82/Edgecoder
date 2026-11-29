<script lang="ts">
  // A finished turn's tool activity, folded into one muted line ("Ran 2 commands, read 3 files ›")
  // that opens the steps when clicked.
  import { ChevronRight, ListChecks, Terminal, Globe, Wrench, FileText } from "@lucide/svelte";

  interface Props {
    text: string;
    /** Shown after the text, quieter ("5 steps"). */
    detail?: string;
    /** Which icon leads: commands, web, files or anything else. */
    kind?: "commands" | "web" | "files" | "steps" | "tool";
    expanded: boolean;
    onToggle: () => void;
    /** The element the line opens (aria-controls). */
    controls?: string;
  }
  let { text, detail, kind = "steps", expanded, onToggle, controls }: Props = $props();
  const Icon = $derived(kind === "commands" ? Terminal : kind === "web" ? Globe : kind === "files" ? FileText : kind === "tool" ? Wrench : ListChecks);
</script>

<button type="button" class="activity-line steps-summary" aria-expanded={expanded} aria-controls={controls} onclick={onToggle}>
  <span class="icon" aria-hidden="true"><Icon size={15} /></span>
  <span class="text steps-text">{text}</span>
  {#if detail}<span class="detail steps-count">· {detail}</span>{/if}
  <span class="chev" class:open={expanded} aria-hidden="true"><ChevronRight size={14} /></span>
</button>

<style>
  .activity-line {
    display: inline-flex;
    max-width: 100%;
    align-items: center;
    gap: 8px;
    margin: 0 0 10px -8px;
    padding: 4px 8px;
    border: none;
    border-radius: 999px;
    background: none;
    color: var(--text-secondary);
    font: inherit;
    font-size: var(--fs-sm);
    cursor: pointer;
    transition: background-color 0.12s, color 0.12s;
  }
  .activity-line:hover {
    background: var(--bg-surface);
    color: var(--text-primary);
  }
  .icon {
    display: inline-flex;
    flex: none;
  }
  .text {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .detail {
    flex: none;
    white-space: nowrap;
    color: var(--text-muted);
  }
  .chev {
    display: inline-flex;
    flex: none;
    color: var(--text-muted);
    transition: transform 0.15s;
  }
  .chev.open {
    transform: rotate(90deg);
  }
  @media (prefers-reduced-motion: reduce) {
    .chev { transition: none; }
  }
</style>
