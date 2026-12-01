<script lang="ts">
  // Settings → General → Checkout (src/apps/ide/checkout-freshness.ts): before each message in a Code
  // chat or session, a checkout that is behind its remote branch is fast-forwarded when that's safe
  // (no uncommitted changes, nothing of its own on top). Off: it's left alone and the agent is told.
  // Kept by this computer's IDE server (~/.edgecoder/checkout.json), so chats and sessions follow it.
  import { onMount } from "svelte";
  import { getCheckoutSetting, setCheckoutSetting } from "../lib/api";

  let enabled = $state<boolean | null>(null);
  let error = $state<string | null>(null);

  onMount(async () => {
    try {
      enabled = (await getCheckoutSetting()).autoUpdate;
    } catch (err) {
      error = (err as Error).message || "Couldn't read it from the IDE server.";
    }
  });

  async function toggle() {
    if (enabled === null) return;
    try {
      enabled = (await setCheckoutSetting(!enabled)).autoUpdate;
      error = null;
    } catch (err) {
      error = (err as Error).message || "Not saved";
    }
  }
</script>

<section class="sp-group" aria-labelledby="gen-checkout">
  <h2 class="sp-group-title" id="gen-checkout">Checkout</h2>
  <div class="sp-card">
    <div class="sp-row">
      <div class="sp-text">
        <span class="sp-title">Keep the checkout current</span>
        <span class="sp-desc">
          Before each message, pull new commits when it's safe. Off: the agent is told how far behind it is.
          {#if error}<br /><span class="sp-err">{error}</span>{/if}
        </span>
      </div>
      <div class="sp-controls">
        <button class="sp-switch" role="switch" aria-checked={enabled ?? true} aria-label="Keep the checkout current" disabled={enabled === null} onclick={() => void toggle()}></button>
      </div>
    </div>
  </div>
</section>
