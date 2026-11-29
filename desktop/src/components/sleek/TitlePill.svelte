<script lang="ts">
  // The floating title: the open conversation, project or bit in a small centred glass pill, with
  // an optional quieter second line (the project, the bit's role, where it ran).
  import type { Snippet } from "svelte";

  interface Props {
    title: string;
    subtitle?: string | null;
    /** Full text on hover (a path, say) when the pill shows a short name. */
    tip?: string;
    /** Something small before the title (an avatar). */
    lead?: Snippet;
    /** Part of the window's drag region (the title bar). */
    drag?: boolean;
  }
  let { title, subtitle = null, tip, lead, drag = false }: Props = $props();
</script>

<div class="title-pill" class:two={!!subtitle} title={tip ?? (subtitle ? `${title} · ${subtitle}` : title)} data-tauri-drag-region={drag ? "" : undefined} data-testid="title-pill">
  {#if lead}<span class="lead" aria-hidden="true">{@render lead()}</span>{/if}
  <span class="lines" data-tauri-drag-region={drag ? "" : undefined}>
    <span class="name" data-tauri-drag-region={drag ? "" : undefined}>{title}</span>
    {#if subtitle}<span class="sub" data-tauri-drag-region={drag ? "" : undefined}>{subtitle}</span>{/if}
  </span>
</div>

<style>
  .title-pill {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
    max-width: 100%;
    min-height: 30px;
    padding: 4px 16px;
    border: 0.5px solid var(--border-strong);
    border-radius: 999px;
    background: color-mix(in srgb, var(--bg-elevated) 72%, transparent);
    -webkit-backdrop-filter: saturate(1.4) blur(14px);
    backdrop-filter: saturate(1.4) blur(14px);
    box-shadow: var(--shadow-sm);
    line-height: 1.2;
  }
  .title-pill.two {
    padding: 3px 18px;
  }
  .lead {
    display: inline-flex;
    flex: none;
    margin-left: -8px;
  }
  .lines {
    display: flex;
    flex-direction: column;
    align-items: center;
    min-width: 0;
  }
  .name {
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--text-primary);
    font-size: var(--fs-sm);
    font-weight: 600;
  }
  .sub {
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--text-secondary);
    font-size: var(--fs-2xs, 11px);
  }
</style>
