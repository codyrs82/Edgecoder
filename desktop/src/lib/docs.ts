/** The docs site: pages keep a short line and link here for the detail. */
export const DOCS_BASE = "https://docs.edgecoder.io";

/** `guide/bots` → https://docs.edgecoder.io/guide/bots */
export function docsUrl(path: string): string {
  return `${DOCS_BASE}/${path.replace(/^\/+/, "")}`;
}
