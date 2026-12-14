import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// An async route handler that lets a guard send (401/403/503) and then returns nothing races
// Fastify: with async onSend hooks the first answer is still in flight when the handler's promise
// resolves, so Fastify sends a second time; that logged a spurious 500 request_failed and
// FST_ERR_REP_ALREADY_SENT on every denied request. Guards that take `reply` are followed by
// `return reply` (Fastify's documented pattern). Line by line, so the scan stays fast under load.
const GUARD_CALL = /^\s*if \(!\(?(?:await )?[\w.]+\(.*\breply\b.*\)\)?\) return;/;
const GUARD_RESULT = /^\s*const (\w+) = (?:await )?[\w.]+\(.*\breply\b.*\);\s*$/;

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : p.endsWith(".ts") ? [p] : [];
  });
}

describe("route guards that send", () => {
  it("are followed by return reply, never a bare return", () => {
    const offenders: string[] = [];
    for (const file of walk("src")) {
      const lines = readFileSync(file, "utf8").split(/\r?\n/);
      lines.forEach((line, i) => {
        if (!line.includes("reply")) return;
        const end = line.trimEnd();
        if (line.includes(") return;") && GUARD_CALL.test(line)) offenders.push(`${file}:${i + 1}: ${line.trim()}`);
        const assigned = end.endsWith(");") && /^\s*const /.test(line) ? GUARD_RESULT.exec(line)?.[1] : undefined;
        if (assigned && lines[i + 1]?.trim() === `if (!${assigned}) return;`) offenders.push(`${file}:${i + 2}: ${lines[i + 1].trim()}`);
      });
    }
    expect(offenders).toEqual([]);
  }, 60_000); // reads every file in src/: slow on a busy disk, not a hang
});
