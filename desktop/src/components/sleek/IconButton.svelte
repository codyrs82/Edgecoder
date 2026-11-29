<script lang="ts">
  // A round icon button: the floating secondary control of the sleek pass (menu, new, search, "…").
  // `label` is both the accessible name and the tooltip, so an icon button is never unnamed.
  import type { Snippet } from "svelte";
  import type { HTMLButtonAttributes } from "svelte/elements";

  interface Props extends Omit<HTMLButtonAttributes, "children"> {
    label: string;
    /** Tooltip, when it should say more than the name. */
    tip?: string;
    /** sm 28 px, md 32 px, lg 40 px. */
    size?: "sm" | "md" | "lg";
    /** raised: a soft lifted circle; ghost: no fill until hovered; accent: the primary action. */
    variant?: "raised" | "ghost" | "accent";
    el?: HTMLButtonElement;
    children: Snippet;
  }
  let { label, tip, size = "md", variant = "ghost", el = $bindable(), children, class: klass = "", type = "button", ...rest }: Props = $props();
</script>

<button bind:this={el} {type} class="sleek-icon-btn {size} {variant} {klass}" aria-label={label} title={tip ?? label} {...rest}>
  {@render children()}
</button>

<style>
  .sleek-icon-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex: none;
    box-sizing: border-box;
    padding: 0;
    border: 0.5px solid transparent;
    border-radius: 999px;
    background: transparent;
    color: var(--text-secondary);
    cursor: pointer;
    transition: background-color 0.12s, color 0.12s, box-shadow 0.12s, border-color 0.12s;
    -webkit-app-region: no-drag;
  }
  .sm { width: 28px; height: 28px; }
  .md { width: 32px; height: 32px; }
  .lg { width: 40px; height: 40px; }
  .raised {
    background: var(--bg-elevated);
    border-color: var(--border);
    box-shadow: var(--shadow-sm);
    color: var(--text-primary);
  }
  .ghost:hover:not(:disabled),
  .ghost[aria-expanded="true"],
  .ghost[aria-pressed="true"] {
    background: var(--bg-elevated);
    color: var(--text-primary);
  }
  .raised:hover:not(:disabled),
  .raised[aria-expanded="true"],
  .raised[aria-pressed="true"] {
    background: var(--bg-surface);
    border-color: var(--border-strong);
  }
  .accent {
    background: var(--accent);
    color: var(--on-accent);
    box-shadow: var(--shadow-sm);
  }
  .accent:hover:not(:disabled) {
    background: var(--accent-hover);
  }
  .sleek-icon-btn:disabled {
    opacity: 0.45;
    cursor: not-allowed;
  }
  .sleek-icon-btn :global(svg) {
    flex: none;
  }
</style>
