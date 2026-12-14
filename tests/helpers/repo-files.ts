import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

/*
 * Repo-wide scan tests read thousands of files. Read one at a time, each open waits on the disk
 * (or a virus scanner on Windows runners) in turn: ~10 ms a file on a busy machine put the scans
 * past their 15 s timeout. Reading them concurrently is several times faster for the same result.
 */

/** Every `.ts` file under `dir`, recursively, with forward-slash paths. */
export async function tsFilesUnder(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries
    .filter((e) => e.isFile() && e.name.endsWith(".ts"))
    .map((e) => join(e.parentPath, e.name).replace(/\\/g, "/"))
    .sort();
}

/** The text of each file (missing or unreadable files are left out), read with bounded concurrency. */
export async function readFiles(files: string[], concurrency = 64): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  let next = 0;
  const worker = async () => {
    while (next < files.length) {
      const f = files[next++];
      try {
        out.set(f, await readFile(f, "utf8"));
      } catch {
        // deleted in the working tree, or not a regular file
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, files.length) }, worker));
  return out;
}
