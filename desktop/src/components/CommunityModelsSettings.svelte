<script lang="ts">
  // Settings → General → Models: "Allow community models", one setting on the account (portal
  // /me/community-models), the same on the web, every Mac and the iPhone. site-docs/guide/community-models.md.
  import { onMount } from "svelte";
  import { allowCommunityModels, loadCommunitySetting, setCommunitySetting } from "../lib/community-models";
  import { notify } from "../lib/toast";

  let busy = $state(false);

  onMount(() => {
    void loadCommunitySetting(true);
  });

  async function toggle() {
    busy = true;
    try {
      await setCommunitySetting(!$allowCommunityModels);
    } catch {
      notify("Couldn't change the setting. Sign in and try again.", "error");
    } finally {
      busy = false;
    }
  }
</script>

<section class="sp-group" aria-labelledby="gen-models">
  <h2 class="sp-group-title" id="gen-models">Models</h2>
  <div class="sp-card">
    <div class="sp-row">
      <div class="sp-text">
        <span class="sp-title">Allow community models</span>
        <span class="sp-desc">Models hosts added that EdgeCoder hasn't reviewed.</span>
      </div>
      <div class="sp-controls">
        <button class="sp-switch" role="switch" aria-checked={$allowCommunityModels} aria-label="Allow community models" disabled={busy} onclick={toggle}></button>
      </div>
    </div>
  </div>
</section>
