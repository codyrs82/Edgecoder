<script lang="ts">
  // Under a reply that was saved mid-turn and never finished (turn-autosave.ts): the app closed
  // while it streamed. Continue asks the model to pick up where it stopped.
  let { onContinue, disabled = false }: { onContinue: () => void; disabled?: boolean } = $props();
</script>

<div class="interrupted" role="status">
  <span>Interrupted</span>
  <button type="button" onclick={onContinue} {disabled}>Continue</button>
</div>

<style>
  .interrupted {
    display: flex;
    align-items: center;
    gap: 10px;
    margin: 4px 0 12px;
    font-size: 0.8rem;
    color: var(--text-secondary);
  }
  button {
    padding: 3px 12px;
    border-radius: 4px;
    border: 1px solid var(--border);
    background: transparent;
    color: var(--text-primary);
    cursor: pointer;
    font: inherit;
  }
  button:hover:not(:disabled) { background: var(--bg-surface); }
  button:disabled { opacity: 0.5; cursor: default; }
  button:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
</style>
