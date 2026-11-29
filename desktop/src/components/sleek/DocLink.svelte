<script lang="ts">
  // A short "learn more" link to the docs site, opened in the system browser. Pages keep one brief
  // line of text and point here for the detail.
  import { open as openShell } from "@tauri-apps/plugin-shell";
  import { docsUrl } from "../../lib/docs";

  let { path, children }: { path: string; children: import("svelte").Snippet } = $props();
  const href = $derived(docsUrl(path));

  function go(e: MouseEvent) {
    e.preventDefault();
    openShell(href).catch(() => window.open(href, "_blank", "noopener,noreferrer"));
  }
</script>

<a class="doc-link" {href} target="_blank" rel="noopener noreferrer" onclick={go}>{@render children()}</a>

<style>
  /* Underlined: a link inside a sentence can't rely on colour alone (WCAG 1.4.1). */
  .doc-link {
    color: var(--accent);
    text-decoration: underline;
    text-underline-offset: 2px;
  }
  .doc-link:hover {
    text-decoration-thickness: 2px;
  }
</style>
