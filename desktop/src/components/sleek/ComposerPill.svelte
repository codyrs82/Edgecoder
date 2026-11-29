<script lang="ts">
  // The composer's floating pill: a raised, fully rounded surface with a hairline border and a soft
  // shadow. ChatInput puts the + button, the text and the round send button inside it.
  import type { Snippet } from "svelte";

  interface Props {
    /** A file is being dragged over it. */
    dragging?: boolean;
    ondragover?: (e: DragEvent) => void;
    ondragleave?: (e: DragEvent) => void;
    ondrop?: (e: DragEvent) => void;
    children: Snippet;
  }
  let { dragging = false, ondragover, ondragleave, ondrop, children }: Props = $props();
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="composer-box" class:dragging data-testid="composer-box" {ondragover} {ondragleave} {ondrop}>
  {@render children()}
</div>

<style>
  /* One ~52 px row that grows with the text, up to 40% of the window. */
  .composer-box {
    position: relative;
    display: flex;
    align-items: flex-end;
    gap: 6px;
    min-height: 52px;
    box-sizing: border-box;
    padding: 8px;
    background: var(--bg-elevated);
    border: 0.5px solid var(--border-strong);
    border-radius: 26px;
    box-shadow: var(--shadow-md);
    transition: border-color 0.15s, box-shadow 0.15s;
  }
  /* The textarea draws no outline of its own; the whole pill carries the focus ring. */
  .composer-box:has(:global(textarea:focus-visible)) {
    outline: 2px solid var(--focus-ring);
    outline-offset: 1px;
  }
  .composer-box.dragging {
    border-color: var(--accent);
    border-style: dashed;
  }
</style>
