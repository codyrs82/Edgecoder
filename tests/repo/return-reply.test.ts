import { describe, expect, it } from "vitest";
import { readFiles, tsFilesUnder } from "../helpers/repo-files.js";

// An async route handler or hook that lets a guard send (401/403/503) and then returns nothing races
// Fastify: with async onSend hooks the first answer is still in flight when the promise resolves, so
// Fastify sends a second time (a spurious 500 request_failed and FST_ERR_REP_ALREADY_SENT on every
// denied request), and in a hook the next hook or the handler still runs. Guards that take `reply`
// and send are followed by `return reply` (Fastify's documented pattern). Line by line, so the scan
// stays fast under load.
const GUARD_CALL = /^\s*if \(!\(?(?:await )?[\w.]+\(.*\breply\b.*\)\)?\) return;/;
const GUARD_CALL_BLOCK = /^\s*if \(!\(?(?:await )?[\w.]+\(.*\breply\b.*\)\)?\) \{\s*$/;
const GUARD_RESULT = /^\s*const (\w+) = (?:await )?[\w.]+\(.*\breply\b.*\);\s*$/;
// reply.code(401).send(...); return;  (same line, or the send's line followed by a bare return)
const SEND_THEN_BARE = /\breply(?:\.\w+\([^)]*\))*\.send\(.*\);\s*return;/;
const SEND_LINE = /^\s*(?:void )?reply(?:\.\w+\([^)]*\))*\.send\(.*\);\s*$/;
// These only set the status code and never send: `return reply` after them alone would leave the
// request open until the socket times out, so every caller sends on the same line.
const CODE_ONLY_GUARDS = ["requireMeshToken", "requirePeerCredential"];

function returnReplyOffenders(file: string, text: string): string[] {
  const offenders: string[] = [];
  const lines = text.split(/\r?\n/);
  lines.forEach((line, i) => {
    if (!line.includes("reply")) return;
    const at = (n: number) => `${file}:${n + 1}: ${lines[n].trim()}`;
    const next = lines[i + 1]?.trim();
    const end = line.trimEnd();
    if (line.includes(") return;") && GUARD_CALL.test(line)) offenders.push(at(i));
    if (next === "return;" && GUARD_CALL_BLOCK.test(line)) offenders.push(at(i + 1));
    if (SEND_THEN_BARE.test(line)) offenders.push(at(i));
    if (next === "return;" && SEND_LINE.test(line)) offenders.push(at(i + 1));
    const assigned = end.endsWith(");") && /^\s*const /.test(line) ? GUARD_RESULT.exec(line)?.[1] : undefined;
    if (assigned && next === `if (!${assigned}) return;`) offenders.push(at(i + 1));
    for (const g of CODE_ONLY_GUARDS) {
      if (!new RegExp(`if \\(.*!(?:[\\w.]+\\.)?${g}\\(`).test(line)) continue;
      // The send is on the same line, or inside the block the line opens (up to its closing brace).
      const block = end.endsWith("{") ? lines.slice(i + 1, lines.findIndex((l, k) => k > i && /^\s*\}/.test(l)) + 1 || i + 6) : [];
      if (![line, ...block].some((l) => /\.send\(/.test(l))) offenders.push(`${at(i)} (${g} only sets the code: send here)`);
    }
  });
  return offenders;
}

describe("route guards that send", () => {
  it("are followed by return reply, never a bare return", async () => {
    const files = await tsFilesUnder("src");
    const texts = await readFiles(files);
    const offenders = files.flatMap((file) => returnReplyOffenders(file, texts.get(file) ?? ""));
    expect(offenders).toEqual([]);
  }, 60_000);

  it("catches each form it looks for", () => {
    const bad = [
      "  if (!authorizeAdmin(req, reply)) return;",
      "  if (!(await requireAgentSelf(req, reply))) return;",
      "  if (!authorizeAdmin(req, reply)) {\n    return;\n  }",
      "  const who = await signedIn(req, reply);\n  if (!who) return;",
      "  if (x) { reply.code(401).send({ error: \"no\" }); return; }",
      "    reply.code(403).send({ error: \"no\" });\n    return;",
      "  if (!requireMeshToken(req as any, reply)) return reply;",
      "  if (!deps.requireMeshToken(req as any, reply)) return reply;",
      "  if (!requirePeerCredential(req as any, reply)) return reply;",
      "  if (!requireMeshToken(req as any, reply)) {\n    return reply;\n  }",
    ];
    for (const src of bad) expect(returnReplyOffenders("f.ts", src), src).not.toEqual([]);
    const good = [
      "  if (!authorizeAdmin(req, reply)) return reply;",
      "  const who = await signedIn(req, reply);\n  if (!who) return reply;",
      "  if (!requireMeshToken(req as any, reply)) return reply.send({ error: \"mesh_unauthorized\" });",
      "  return reply.code(401).send({ error: \"no\" });",
      "  if (!requireMeshToken(req as any, reply)) {\n    const reason = null;\n    return reply.send({ error: \"mesh_unauthorized\" });\n  }",
    ];
    for (const src of good) expect(returnReplyOffenders("f.ts", src), src).toEqual([]);
  });
});
