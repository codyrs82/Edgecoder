<script lang="ts">
  // Settings → General → Bits: the account's cloud failover switch (portal /portal/api/cloud-failover,
  // docs/cloud-workspaces.md). Shown only once the server has failover on; on unless turned off here.
  import { onMount } from "svelte";
  import { getCloudFailover, setCloudFailover } from "../lib/api";
  import { notify } from "../lib/toast";

  let shown = $state(false);
  let enabled = $state(false);
  let busy = $state(false);

  onMount(() => {
    Promise.resolve()
      .then(() => getCloudFailover())
      .then((s) => {
        enabled = s.enabled === true;
        shown = s.serverEnabled === true;
      })
      .catch(() => {
        shown = false;
      });
  });

  async function toggle() {
    if (busy) return;
    const want = !enabled;
    busy = true;
    enabled = want;
    try {
      const s = await setCloudFailover(want);
      enabled = s.enabled === true;
      notify(enabled ? "Bits continue in the cloud while this Mac is away." : "Bits wait for this Mac.", "info");
    } catch (err) {
      enabled = !want;
      notify(`Couldn't save: ${(err as Error).message}`, "error");
    } finally {
      busy = false;
    }
  }
</script>

{#if shown}
  <section class="sp-group" aria-labelledby="gen-bits-cloud">
    <h2 class="sp-group-title" id="gen-bits-cloud">Bits</h2>
    <div class="sp-card">
      <div class="sp-row">
        <div class="sp-text">
          <span class="sp-title">Continue in the cloud</span>
          <span class="sp-desc">When this Mac is away, its bits and Code sessions keep working on GitHub in the cloud.</span>
        </div>
        <div class="sp-controls">
          <button class="sp-switch" role="switch" aria-checked={enabled} aria-label="Continue in the cloud" disabled={busy} onclick={toggle}></button>
        </div>
      </div>
    </div>
  </section>
{/if}
