<script lang="ts">
  import { ranNote, type RanWhere } from "../lib/ran-note";
  let { where }: { where: RanWhere } = $props();
</script>

<p class="ran-note" data-testid="ran-note">{ranNote(where)}</p>

<style>
  .ran-note { margin: 4px 0 0; font-size: var(--fs-xs); color: var(--text-muted); }
</style>
