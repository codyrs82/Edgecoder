import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// Two ways a Fastify handler answers twice that the line-by-line `return reply` scan does not see:
// - `return reply.raw.end()` (or any reply.raw call): the handler resolves with the ServerResponse,
//   which Fastify then tries to send as a second answer (FST_ERR_REP_ALREADY_SENT in the log).
// - an async guard that takes `reply` called without await: its promise is always truthy, so
//   `if (!guard(req, reply))` never stops the handler, which runs and answers next to the guard's 401.
// Parsed with the TypeScript compiler, so the forms are found across lines.

const ROOT = join(__dirname, "..", "..");

function tsFiles(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name !== "node_modules") tsFiles(p, out);
    } else if (/\.tsx?$/.test(e.name) && !e.name.endsWith(".d.ts")) out.push(p);
  }
  return out;
}

const isAsyncFn = (fn: ts.SignatureDeclaration): boolean =>
  Boolean((ts.canHaveModifiers(fn) ? ts.getModifiers(fn) : undefined)?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)) ||
  Boolean(fn.type && /^Promise</.test(fn.type.getText()));
const takesReply = (fn: ts.SignatureDeclaration): boolean => fn.parameters.some((p) => /^_?reply$/.test(p.name.getText()));
const unwrap = (n: ts.Node): ts.Node => {
  let p = n.parent;
  while (ts.isParenthesizedExpression(p) || ts.isAsExpression(p) || ts.isNonNullExpression(p)) p = p.parent;
  return p;
};

export function replyFlowOffenders(files: Array<{ file: string; text: string }>): string[] {
  const parsed = files.filter((f) => f.text.includes("reply")).map((f) => ts.createSourceFile(f.file, f.text, ts.ScriptTarget.Latest, true));
  // Names of async functions (declarations and `const x = async (...)`) that take a `reply`.
  const asyncGuards = new Set<string>();
  for (const sf of parsed) {
    const visit = (n: ts.Node): void => {
      if (ts.isFunctionDeclaration(n) && n.name && isAsyncFn(n) && takesReply(n)) asyncGuards.add(n.name.text);
      if (ts.isVariableDeclaration(n) && n.initializer && (ts.isArrowFunction(n.initializer) || ts.isFunctionExpression(n.initializer)) && isAsyncFn(n.initializer) && takesReply(n.initializer)) asyncGuards.add(n.name.getText());
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  const offenders: string[] = [];
  for (const sf of parsed) {
    const at = (n: ts.Node, why: string) => `${sf.fileName}:${sf.getLineAndCharacterOfPosition(n.getStart()).line + 1}: ${why}: ${n.getText().slice(0, 100)}`;
    const visit = (n: ts.Node): void => {
      if (ts.isReturnStatement(n) && n.expression && /^reply\.raw\.\w+\(/.test(n.expression.getText())) offenders.push(at(n, "returns reply.raw's result (return reply)"));
      if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && asyncGuards.has(n.expression.text) && n.arguments.some((a) => /^_?reply\b/.test(a.getText()))) {
        const p = unwrap(n);
        const awaited = ts.isAwaitExpression(p) || ts.isReturnStatement(p) || ts.isArrowFunction(p) || (ts.isPropertyAccessExpression(p) && /^(then|catch|finally)$/.test(p.name.text) && ts.isAwaitExpression(unwrap(unwrap(p))));
        if (!awaited) offenders.push(at(n, "async guard not awaited"));
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return offenders;
}

describe("reply flow", () => {
  it("never returns reply.raw's result and always awaits async guards", () => {
    const files = tsFiles(join(ROOT, "src")).map((p) => ({ file: relative(ROOT, p), text: readFileSync(p, "utf8") }));
    expect(replyFlowOffenders(files)).toEqual([]);
  }, 60_000);

  it("catches each form it looks for", () => {
    const guard = "async function requireOp(req: unknown, reply: any): Promise<boolean> { return false; }\n";
    const bad = [
      "app.get('/x', async (req, reply) => { if (reply.raw.headersSent) return reply.raw.end(); return reply.send({}); });",
      `${guard}app.get('/x', async (req, reply) => { if (!requireOp(req, reply)) return reply; return reply.send({}); });`,
      `const gate = async (req: unknown, reply: any) => true;\napp.get('/x', async (req, reply) => { if (!gate(req, reply)) return reply; });`
    ];
    for (const text of bad) expect(replyFlowOffenders([{ file: "f.ts", text }]), text).not.toEqual([]);
    const good = [
      "app.get('/x', async (req, reply) => { if (reply.raw.headersSent) { reply.raw.end(); return reply; } return reply.send({}); });",
      `${guard}app.get('/x', async (req, reply) => { if (!(await requireOp(req, reply))) return reply; return reply.send({}); });`,
      `${guard}app.get('/x', async (req, reply) => { const ok = await requireOp(req, reply).finally(() => {}); return ok ? reply.send({}) : reply; });`
    ];
    for (const text of good) expect(replyFlowOffenders([{ file: "f.ts", text }]), text).toEqual([]);
  });
});
