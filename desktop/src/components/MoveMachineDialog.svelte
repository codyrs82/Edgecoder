<script lang="ts">
  // This computer's hosting agent is enrolled to another account that still has unpaid earnings
  // (lib/network-enrollment.ts, state "confirm_move"): one short question before moving it.
  import { thisMachineLabel } from "../lib/agent-paused";

  // The portal does not say which account it hosts for now (it never hands one account's address to another).
  let {
    accountEmail,
    busy = false,
    onMove,
    onLater,
  }: { accountEmail: string; busy?: boolean; onMove: () => void; onLater: () => void } = $props();
</script>

<div class="move-backdrop">
  <div class="sp-card move-machine" role="dialog" aria-modal="true" aria-labelledby="move-machine-title">
    <div class="sp-text">
      <span class="sp-title" id="move-machine-title">Move {thisMachineLabel().replace(/^This /, "this ")} to {accountEmail}?</span>
      <span class="sp-desc">It hosts for another account now. Earnings already credited stay with that account.</span>
    </div>
    <div class="actions">
      <button class="primary" disabled={busy} onclick={onMove}>Move it now</button>
      <button disabled={busy} onclick={onLater}>Not now</button>
    </div>
  </div>
</div>

<style>
  .move-backdrop {
    position: fixed;
    inset: 0;
    display: grid;
    place-items: center;
    background: var(--scrim);
    z-index: 1000;
    padding: 16px;
  }
  .move-machine { max-width: 440px; display: flex; flex-direction: column; gap: 14px; padding: 18px; }
  .actions { display: flex; gap: 8px; justify-content: flex-end; flex-wrap: wrap; }
</style>
