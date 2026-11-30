// #24: the app's toasts, on svelte-sonner (the toast shadcn-svelte ships). One place decides how
// each kind behaves: errors stay until dismissed, everything else leaves by itself.
import { toast } from "svelte-sonner";

export type ToastKind = "error" | "info" | "success";

/** `id` makes a later toast replace an earlier one from the same source instead of stacking. */
/** `durationMs`: how long a non-error toast stays (the library default otherwise). */
/** Without an `id` the text is the id: the same message shows once, not once per call (no toast storms). */
export function notify(text: string, kind: ToastKind = "info", id?: string, durationMs?: number): void {
  const key = id ?? `${kind}:${text}`;
  if (kind === "error") toast.error(text, { id: key, duration: Number.POSITIVE_INFINITY, closeButton: true });
  else toast[kind](text, durationMs ? { id: key, duration: durationMs } : { id: key });
}
