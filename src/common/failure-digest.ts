// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Failure digests (docs/failure-digest.md): when a command the coding agent ran fails (a test, a
 * build, a typecheck, a crash), its output is parsed into a short digest the model reads first:
 * which tool failed, the faulting file:line(:col), the message, and a few lines of the source
 * around that line. The model then fixes it with the smallest edit instead of reading the whole
 * log, and the loop re-runs the command once (FixLoop below).
 *
 * Pure and dependency-free: the Mac's Code engine (src/apps/ide) and the cloud workspace loop
 * (src/portal/cloud-workspaces) both use it; each reads source lines its own way (the local disk,
 * the workspace's /v1/read) and passes them in.
 *
 * Parsers, tried in order (each only when its output has its own markers): tsc, cargo/rustc,
 * gcc/clang, eslint (stylish), pytest, go test, vitest/jest, Python tracebacks, Node stack traces,
 * then a generic `file:line(:col): message` with an error word.
 */

export type FailureTool = "tsc" | "eslint" | "vitest" | "jest" | "pytest" | "go" | "cargo" | "node" | "python" | "gcc" | "generic";

export interface FailureLocation {
  /** Relative to the project root when it was inside it; otherwise as printed. */
  file: string;
  line: number;
  col?: number;
  message: string;
}

export interface ParsedFailure {
  tool: FailureTool;
  /** The primary location first; at most MAX_LOCATIONS. */
  locations: FailureLocation[];
}

export interface SourceContext {
  /** 1-based number of lines[0]. */
  start: number;
  lines: string[];
}

export interface FailureDigest extends ParsedFailure {
  command: string;
  exitCode: number;
  /** Lines around the primary location, when its file could be read. */
  context?: SourceContext;
}

/** What every digest's text starts with (hasFailureDigest finds it in a tool result). */
export const FAILURE_DIGEST_HEADER = "[Failure digest]";
export const MAX_LOCATIONS = 5;
/** Lines shown on each side of the faulting line. */
export const CONTEXT_LINES = 3;
const MAX_MESSAGE = 300;
const MAX_SOURCE_LINE = 200;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** ANSI colour and cursor codes (vitest, cargo and tsc --pretty colour their output). */
export function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\r(?!\n)/g, "\n");
}

const clipMessage = (s: string) => {
  const t = s.trim().replace(/\s+/g, " ");
  return t.length > MAX_MESSAGE ? `${t.slice(0, MAX_MESSAGE - 1)}…` : t;
};

/** A path as the project knows it: `file://` and `./` dropped, made relative to `root` when inside it. */
export function normalizePath(raw: string, root?: string): string {
  let p = raw.trim().replace(/^file:\/\//, "").replace(/^["'`(]+|["'`),]+$/g, "");
  if (root) {
    const r = root.replace(/\/+$/, "");
    if (r && (p === r || p.startsWith(`${r}/`))) p = p.slice(r.length + 1);
  }
  while (p.startsWith("./")) p = p.slice(2);
  return p;
}

/** Library, runtime and toolchain frames: never the place to fix. */
export function isLibraryPath(p: string): boolean {
  return /(^|\/)node_modules\/|^node:|^internal\/|^<anonymous>|^native$|site-packages\/|dist-packages\/|\/lib\/python\d[\d.]*\/|<frozen |^\/rustc\/|\/\.cargo\/registry\/|\/\.rustup\/|\/go\/src\/(runtime|testing|internal)\/|^\/usr\/(lib|include|local\/go|local\/lib)\/|^\/opt\/homebrew\/|^\/Library\/Frameworks\//.test(p);
}

/** Outside the project: an absolute path that wasn't under `root` (when root is known). */
function outside(p: string, root?: string): boolean {
  return !!root && p.startsWith("/");
}

function loc(file: string, line: string | number, col: string | number | undefined, message: string, root?: string): FailureLocation | null {
  const f = normalizePath(file, root);
  const n = Number(line);
  if (!f || !Number.isInteger(n) || n <= 0) return null;
  const c = col === undefined || col === "" ? undefined : Number(col);
  return { file: f, line: n, ...(c !== undefined && Number.isInteger(c) && c > 0 ? { col: c } : {}), message: clipMessage(message) };
}

/** Project frames before library ones, duplicates (same file and line) dropped, at most MAX_LOCATIONS. */
function rank(list: Array<FailureLocation | null>, root?: string): FailureLocation[] {
  const seen = new Set<string>();
  const ours: FailureLocation[] = [];
  const theirs: FailureLocation[] = [];
  for (const l of list) {
    if (!l) continue;
    const k = `${l.file}:${l.line}`;
    if (seen.has(k)) continue;
    seen.add(k);
    (isLibraryPath(l.file) || outside(l.file, root) ? theirs : ours).push(l);
  }
  return [...ours, ...theirs].slice(0, MAX_LOCATIONS);
}

type Parser = (lines: string[], text: string, ctx: { command: string; root?: string }) => FailureLocation[] | null;

// ---------------------------------------------------------------------------
// Parsers
// ---------------------------------------------------------------------------

/** tsc: `src/a.ts(12,5): error TS2322: …` and the --pretty `src/a.ts:12:5 - error TS2322: …`. */
const tsc: Parser = (lines, _t, { root }) => {
  const out: Array<FailureLocation | null> = [];
  for (const l of lines) {
    const m = /^\s*(.+?\.(?:[cm]?[jt]sx?|vue|svelte))\((\d+),(\d+)\): error (TS\d+): (.*)$/.exec(l) ?? /^\s*(.+?\.(?:[cm]?[jt]sx?|vue|svelte)):(\d+):(\d+) - error (TS\d+): (.*)$/.exec(l);
    if (m) out.push(loc(m[1], m[2], m[3], `${m[4]}: ${m[5]}`, root));
  }
  return out.length ? rank(out, root) : null;
};

/** rustc / cargo: `error[E0308]: mismatched types` then ` --> src/main.rs:4:18`; and panics. */
const cargo: Parser = (lines, _t, { root }) => {
  const out: Array<FailureLocation | null> = [];
  let pending: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const head = /^error(\[E\d+\])?: (.+)$/.exec(l);
    if (head) {
      // "could not compile `x`" and "aborting due to" close a build; they point nowhere.
      pending = /^(could not compile|aborting due to)/.test(head[2]) ? null : `${head[1] ? `${head[1].slice(1, -1)}: ` : ""}${head[2]}`;
      continue;
    }
    if (/^warning(\[\w+\])?: /.test(l)) {
      pending = null;
      continue;
    }
    const arrow = /^\s*--> (.+?):(\d+):(\d+)\s*$/.exec(l);
    if (arrow && pending) {
      out.push(loc(arrow[1], arrow[2], arrow[3], pending, root));
      pending = null;
      continue;
    }
    // Rust ≥ 1.73: `thread 'main' panicked at src/main.rs:4:5:` then the message line.
    const panicNew = /^thread '([^']*)' panicked at (.+?):(\d+):(\d+):\s*$/.exec(l);
    if (panicNew) {
      out.push(loc(panicNew[2], panicNew[3], panicNew[4], `panicked: ${lines[i + 1]?.trim() || `thread '${panicNew[1]}'`}`, root));
      continue;
    }
    // Older: `thread 'main' panicked at 'msg', src/main.rs:4:5`.
    const panicOld = /^thread '([^']*)' panicked at '(.*)', (.+?):(\d+):(\d+)\s*$/.exec(l);
    if (panicOld) out.push(loc(panicOld[3], panicOld[4], panicOld[5], `panicked: ${panicOld[2]}`, root));
  }
  return out.length ? rank(out, root) : null;
};

/** gcc / clang: `src/a.c:12:5: error: use of undeclared identifier 'x'`. */
const gcc: Parser = (lines, _t, { root }) => {
  const out: Array<FailureLocation | null> = [];
  for (const l of lines) {
    const m = /^(.+?\.(?:c|cc|cpp|cxx|c\+\+|h|hh|hpp|hxx|m|mm)):(\d+):(\d+): (?:fatal )?error: (.*)$/.exec(l);
    if (m) out.push(loc(m[1], m[2], m[3], m[4], root));
  }
  return out.length ? rank(out, root) : null;
};

/** eslint's default (stylish) format: a file line, then `  12:5  error  message  rule`. */
const eslint: Parser = (lines, _t, { root }) => {
  const errors: Array<FailureLocation | null> = [];
  const warnings: Array<FailureLocation | null> = [];
  let file: string | null = null;
  for (const l of lines) {
    if (/^\S.*\.(?:[cm]?[jt]sx?|vue|svelte|json|md)$/.test(l) && !/\s{2,}/.test(l)) {
      file = l.trim();
      continue;
    }
    const m = /^\s+(\d+):(\d+)\s+(error|warning)\s+(.+?)(?:\s{2,}(\S+))?\s*$/.exec(l);
    if (m && file) (m[3] === "error" ? errors : warnings).push(loc(file, m[1], m[2], m[5] ? `${m[4]} (${m[5]})` : m[4], root));
    else if (!l.trim()) file = null;
  }
  const list = errors.length ? errors : warnings;
  return list.length ? rank(list, root) : null;
};

/**
 * pytest. Each failure's section ends its long traceback with `path.py:LINE: ExcType` (`--tb=long`,
 * the default) or names frames `path.py:LINE: in func` with `E   …` lines after the last (`--tb=short`);
 * `--tb=line` prints `path.py:LINE: message`. The message is the section's first `E` line.
 */
const pytest: Parser = (lines, text, { command, root }) => {
  if (!/(^|\s)(py\.test|pytest)\b|-m pytest/.test(command) && !/^=+ (FAILURES|ERRORS|short test summary info) =+$/m.test(text) && !/^_{3,} .+ _{3,}$/m.test(text)) return null;
  const out: Array<FailureLocation | null> = [];
  const sections: string[][] = [];
  let cur: string[] = [];
  for (const l of lines) {
    if (/^_{3,} .+ _{3,}$/.test(l) || /^=+ .* =+$/.test(l)) {
      if (cur.length) sections.push(cur);
      cur = [];
      if (/^=+ short test summary info =+$/.test(l)) cur.push("\u0000summary");
      continue;
    }
    cur.push(l);
  }
  if (cur.length) sections.push(cur);
  for (const s of sections) {
    if (s[0] === "\u0000summary") continue;
    let excLoc: { file: string; line: string; exc: string } | null = null;
    let frameLoc: { file: string; line: string } | null = null;
    let lineMsg: { file: string; line: string; msg: string } | null = null;
    let firstE: string | null = null;
    for (const l of s) {
      const m = /^(\S+?\.py):(\d+): (.*)$/.exec(l);
      if (m) {
        if (/^in \S+$/.test(m[3])) frameLoc = isLibraryPath(m[1]) && frameLoc ? frameLoc : { file: m[1], line: m[2] };
        else if (/^[A-Za-z_][\w.]*$/.test(m[3])) excLoc = { file: m[1], line: m[2], exc: m[3] };
        else lineMsg ??= { file: m[1], line: m[2], msg: m[3] };
        continue;
      }
      const e = /^E\s{2,}(.*)$/.exec(l) ?? /^E\s*$/.exec(l);
      if (e && firstE === null && e[1]?.trim()) firstE = e[1].trim();
    }
    if (excLoc) {
      const msg = firstE ? (firstE.startsWith(excLoc.exc) ? firstE : `${excLoc.exc}: ${firstE}`) : excLoc.exc;
      out.push(loc(excLoc.file, excLoc.line, undefined, msg, root));
    } else if (frameLoc) out.push(loc(frameLoc.file, frameLoc.line, undefined, firstE ?? "test failed", root));
    else if (lineMsg) out.push(loc(lineMsg.file, lineMsg.line, undefined, lineMsg.msg, root));
  }
  if (!out.length) {
    // No traceback (e.g. -q --tb=no): the summary still names the test and the message.
    for (const l of lines) {
      const f = /^(?:FAILED|ERROR) (\S+?\.py)(?:::\S+)? - (.*)$/.exec(l);
      if (f) out.push(loc(f[1], 1, undefined, f[2], root));
    }
  }
  return out.length ? rank(out, root) : null;
};

/** go test and go build: `--- FAIL: TestX` with `    x_test.go:9: msg`, `./x.go:5:9: undefined: foo`, and panics. */
const goTest: Parser = (lines, text, { command, root }) => {
  if (!/(^|\s|&&\s*)go (test|build|run|vet)\b/.test(command) && !/^--- FAIL: |^FAIL\s|^# \S+$|^panic: .*\n\s*\ngoroutine \d+/m.test(text)) return null;
  const out: Array<FailureLocation | null> = [];
  let inFail = false;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (/^\s*--- FAIL: /.test(l)) {
      inFail = true;
      continue;
    }
    if (/^\s*--- (PASS|SKIP): |^(ok|FAIL|PASS)\b/.test(l)) inFail = false;
    const t = inFail ? /^\s+(\S+?\.go):(\d+): (.*)$/.exec(l) : null;
    if (t) {
      out.push(loc(t[1], t[2], undefined, t[3], root));
      continue;
    }
    const c = /^(\S+?\.go):(\d+):(\d+): (.*)$/.exec(l);
    if (c) {
      out.push(loc(c[1], c[2], c[3], c[4], root));
      continue;
    }
    const p = /^panic: (.*)$/.exec(l);
    if (p) {
      // The first frame (`\t/path/file.go:12 +0x1d`) outside the runtime and testing packages.
      for (let j = i + 1; j < lines.length; j++) {
        const f = /^\s+(\S+?\.go):(\d+)(?: \+0x[0-9a-f]+)?$/.exec(lines[j]);
        if (f && !isLibraryPath(f[1])) {
          out.push(loc(f[1], f[2], undefined, `panic: ${p[1]}`, root));
          break;
        }
      }
    }
  }
  return out.length ? rank(out, root) : null;
};

const JS_ERROR = /^\s*(?:Uncaught\s+)?((?:[A-Z]\w*)?(?:Error|Exception)(?:\s*\[[\w-]+\])?):\s*(.*)$/;
/** `at fn (file:12:5)`, `at file:12:5`, `at async fn (file:///x.mjs:3:7)`. */
const JS_FRAME = /^\s*at (?:.*? \()?((?:file:\/\/)?[^\s()]+?):(\d+):(\d+)\)?\s*$/;

/**
 * vitest and jest. A failure block starts at ` FAIL  file > test` or `● suite › test`; its message is
 * the first error line (vitest) or the first line after the `●` title (jest), its place the first
 * `❯ file:line:col` (vitest) or project stack frame.
 */
const jsTests: Parser = (lines, text, { command, root }) => {
  const vitest = /\bvitest\b/.test(command) || /^\s*(❯|>) .+:\d+:\d+\s*$/m.test(text) && /\bFAIL\b/.test(text) || /⎯{3,}/.test(text);
  const jest = /\bjest\b/.test(command) || /^\s*● /m.test(text);
  if (!vitest && !jest) return null;
  const out: Array<FailureLocation | null> = [];
  const starts: number[] = [];
  lines.forEach((l, i) => {
    if (/^\s*(?:FAIL\s+\S|● (?!Console))/.test(l)) starts.push(i);
  });
  for (let b = 0; b < starts.length; b++) {
    const from = starts[b];
    const to = starts[b + 1] ?? lines.length;
    const title = lines[from].trim();
    let message: string | null = null;
    let where: { file: string; line: string; col: string } | null = null;
    for (let i = from + 1; i < to; i++) {
      const l = lines[i];
      if (message === null) {
        const e = JS_ERROR.exec(l);
        if (e) message = `${e[1]}: ${e[2]}`;
        else if (title.startsWith("●") && l.trim() && !/^\s*at /.test(l)) message = l.trim();
      }
      const v = /^\s*(?:❯|>)\s+(?:\S+\s+)?(\S+?):(\d+):(\d+)\s*$/.exec(l) ?? JS_FRAME.exec(l);
      if (v && !where && !isLibraryPath(normalizePath(v[1], root))) where = { file: v[1], line: v[2], col: v[3] };
    }
    if (where) out.push(loc(where.file, where.line, where.col, message ?? title.replace(/^(FAIL|●)\s+/, ""), root));
  }
  return out.length ? rank(out, root) : null;
};

/** Python tracebacks (the last one wins: a chained exception's cause comes first). */
const python: Parser = (lines, _t, { root }) => {
  let start = -1;
  lines.forEach((l, i) => {
    if (/^Traceback \(most recent call last\):\s*$/.test(l)) start = i;
  });
  // A SyntaxError at import time has no "Traceback" header when it's the script itself.
  if (start < 0) start = lines.findIndex((l) => /^\s+File ".+", line \d+\s*$/.test(l)) - 1;
  if (start < -1) return null;
  const frames: Array<{ file: string; line: string }> = [];
  let message: string | null = null;
  for (let i = start + 1; i < lines.length; i++) {
    const f = /^\s+File "(.+)", line (\d+)(?:, in .+)?\s*$/.exec(lines[i]);
    if (f) {
      frames.push({ file: f[1], line: f[2] });
      continue;
    }
    if (frames.length && /^[A-Za-z_][\w.]*(?:Error|Exception|Exit|Interrupt|Warning|Failure|error)?(?::\s.*)?$/.test(lines[i]) && !/^\s/.test(lines[i])) {
      message = lines[i];
      break;
    }
  }
  if (!frames.length) return null;
  const ours = [...frames].reverse().filter((f) => !isLibraryPath(f.file) && !outside(normalizePath(f.file, root), root));
  const pick = ours[0] ?? frames[frames.length - 1];
  const rest = [...frames].reverse().filter((f) => f !== pick);
  return rank([loc(pick.file, pick.line, undefined, message ?? "Python exception", root), ...rest.map((f) => loc(f.file, f.line, undefined, "(called from here)", root))], root);
};

/** Node: `Error: boom` and its stack, or the `/path/file.js:5` header a SyntaxError prints. */
const node: Parser = (lines, _t, { root }) => {
  const out: Array<FailureLocation | null> = [];
  for (let i = 0; i < lines.length; i++) {
    const header = /^((?:file:\/\/)?\/\S+?\.[cm]?[jt]sx?):(\d+)\s*$/.exec(lines[i]);
    if (header) {
      // The error line comes a few lines later (after the source line and the caret).
      const err = lines.slice(i + 1, i + 8).map((l) => JS_ERROR.exec(l)).find(Boolean);
      if (err) out.push(loc(header[1], header[2], undefined, `${err[1]}: ${err[2]}`, root));
      continue;
    }
    const e = JS_ERROR.exec(lines[i]);
    if (!e) continue;
    for (let j = i + 1; j < Math.min(lines.length, i + 40); j++) {
      const f = JS_FRAME.exec(lines[j]);
      if (!f) {
        if (/^\s*at /.test(lines[j]) || !lines[j].trim()) continue;
        if (j > i + 1 && !/^\s/.test(lines[j])) break;
        continue;
      }
      if (isLibraryPath(normalizePath(f[1], root))) continue;
      out.push(loc(f[1], f[2], f[3], `${e[1]}: ${e[2]}`, root));
      break;
    }
  }
  return out.length ? rank(out, root) : null;
};

/** Commands whose `file:line:` output is a search result, not an error. */
const SEARCH_COMMAND = /^\s*(?:grep|egrep|fgrep|rg|ag|ack|git\s+(?:grep|log|diff|show|blame)|cat|head|tail|sed|awk|less|nl)\b/;

/** Anything else that prints `file:line(:col): message` with an error word (or a column). */
const generic: Parser = (lines, _t, { command, root }) => {
  if (SEARCH_COMMAND.test(command)) return null;
  const out: Array<FailureLocation | null> = [];
  for (const l of lines) {
    const m = /^\s*([^\s:()"'`]+\.[A-Za-z][A-Za-z0-9]{0,5}):(\d+)(?::(\d+))?:?\s+(?:-\s+)?(.+)$/.exec(l);
    if (!m) continue;
    if (m[3] === undefined && !/\b(error|fatal|failed|failure|panic|exception|undefined|cannot|can't|not found|unexpected|invalid|missing)\b/i.test(m[4])) continue;
    if (/^(warning|note|info)\b/i.test(m[4])) continue;
    out.push(loc(m[1], m[2], m[3], m[4].replace(/^(?:error|Error|ERROR)\s*:\s*/, ""), root));
  }
  return out.length ? rank(out, root) : null;
};

const PARSERS: Array<[FailureTool | ((text: string, command: string) => FailureTool), Parser]> = [
  ["tsc", tsc],
  ["cargo", cargo],
  ["gcc", gcc],
  ["eslint", eslint],
  ["pytest", pytest],
  ["go", goTest],
  [(text, command) => (/\bjest\b/.test(command) || (/^\s*● /m.test(text) && !/\bvitest\b/.test(command + text)) ? "jest" : "vitest"), jsTests],
  ["python", python],
  ["node", node],
  ["generic", generic],
];

/**
 * The failure in a failed command's output (stdout and stderr together), or null when nothing in it
 * names a place in the code. `root`: the project's absolute path, so absolute paths in the output
 * become relative ones.
 */
export function parseFailure(output: string, opts: { command?: string; root?: string } = {}): ParsedFailure | null {
  const text = stripAnsi(output);
  if (!text.trim()) return null;
  const lines = text.split("\n");
  const ctx = { command: opts.command ?? "", root: opts.root };
  for (const [tool, parse] of PARSERS) {
    const found = parse(lines, text, ctx);
    if (found?.length) return { tool: typeof tool === "function" ? tool(text, ctx.command) : tool, locations: found };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

/** The lines around `line` (1-based) of a file's content. */
export function sourceContext(content: string, line: number, around = CONTEXT_LINES): SourceContext | undefined {
  const all = content.split("\n");
  if (line < 1 || line > all.length) return undefined;
  const start = Math.max(1, line - around);
  const end = Math.min(all.length, line + around);
  return { start, lines: all.slice(start - 1, end).map((l) => (l.length > MAX_SOURCE_LINE ? `${l.slice(0, MAX_SOURCE_LINE)}…` : l)) };
}

const where = (l: FailureLocation) => `${l.file}:${l.line}${l.col ? `:${l.col}` : ""}`;

/** One line for a card header: "tsc · src/a.ts:12:5 · TS2322: Type 'string' is not …". */
export function digestSummary(d: Pick<FailureDigest, "tool" | "locations">): string {
  const p = d.locations[0];
  return `${d.tool} · ${where(p)} · ${p.message.length > 120 ? `${p.message.slice(0, 119)}…` : p.message}`;
}

/** The digest as the model (and the expanded card) reads it. */
export function renderDigest(d: FailureDigest): string {
  const p = d.locations[0];
  const out = [`${FAILURE_DIGEST_HEADER} \`${d.command.length > 200 ? `${d.command.slice(0, 199)}…` : d.command}\` failed (exit ${d.exitCode}) · ${d.tool}`, `${where(p)}: ${p.message}`];
  if (d.context) {
    const width = String(d.context.start + d.context.lines.length - 1).length;
    d.context.lines.forEach((text, i) => {
      const n = d.context!.start + i;
      out.push(`${n === p.line ? ">" : " "} ${String(n).padStart(width)} | ${text}`);
      if (n === p.line && p.col) out.push(`  ${" ".repeat(width)} | ${" ".repeat(Math.max(0, p.col - 1))}^`);
    });
  }
  const more = d.locations.slice(1);
  if (more.length) out.push(`Also: ${more.map((l) => `${where(l)} ${l.message}`).join("; ")}`);
  return out.join("\n");
}

/** What the model is asked to do once a digest is shown (the loop's small-fix nudge). */
export function smallFixNudge(d: Pick<FailureDigest, "locations">, o: { editTool: string; oldKey: string; newKey: string; rerun: boolean }): string {
  const file = d.locations[0]?.file;
  return [
    `Fix this with the smallest edit: ${o.editTool} on ${file ?? "the file"} with an exact ${o.oldKey}/${o.newKey} that covers only the faulty line(s); read more of the file first only if the lines above aren't enough.`,
    o.rerun ? "EdgeCoder re-runs the same command after your edit." : "Then run the same command again to check.",
  ].join(" ");
}

/** True when a tool result carries a digest (FixLoop: the command failed at a known place). */
export function hasFailureDigest(text: string): boolean {
  return text.startsWith(FAILURE_DIGEST_HEADER) || text.includes(`\n${FAILURE_DIGEST_HEADER}`);
}

/** Head and tail of a long output, with how much was cut in between. */
export function truncateMiddle(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.4);
  const tail = max - head;
  return `${text.slice(0, head)}\n… (${text.length - max} characters cut) …\n${text.slice(text.length - tail)}`;
}

/** Characters of each raw stream the model gets after a digest (the full output stays in the app). */
export const RAW_AFTER_DIGEST = 4_000;

/**
 * Parse a failed command's output and attach source lines: `read` gives a project file's content
 * (relative path) or null when it can't or mustn't be read. Null when the command didn't fail, timed
 * out, or nothing in the output names a place in the code.
 */
export function buildFailureDigest(i: { command: string; exitCode: number; output: string; root?: string; timedOut?: boolean; read?: (file: string) => string | null }): FailureDigest | null {
  const parsed = failureToDigest(i);
  if (!parsed) return null;
  const content = i.read ? safeRead(i.read, parsed.locations[0].file) : null;
  return withContext(parsed, content);
}

/** The parse step of buildFailureDigest, for a caller that reads the source asynchronously (the cloud). */
export function failureToDigest(i: { command: string; exitCode: number; output: string; root?: string; timedOut?: boolean }): FailureDigest | null {
  if (i.exitCode === 0 || i.timedOut) return null;
  const parsed = parseFailure(i.output, { command: i.command, root: i.root });
  return parsed ? { ...parsed, command: i.command, exitCode: i.exitCode } : null;
}

/** The digest with the lines around its primary location (unchanged when the content is missing). */
export function withContext(d: FailureDigest, content: string | null): FailureDigest {
  const ctx = content === null ? undefined : sourceContext(content, d.locations[0].line);
  return ctx ? { ...d, context: ctx } : d;
}

function safeRead(read: (file: string) => string | null, file: string): string | null {
  try {
    return read(file);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// The fix loop's bookkeeping
// ---------------------------------------------------------------------------

/** Automatic re-runs of one command per turn. */
export const MAX_AUTO_RERUNS = 3;

/**
 * One turn's fix-and-re-run state (pure; the agent loop does the running). A command whose result
 * carries a digest becomes the pending failure; a successful edit afterwards makes it due for one
 * automatic re-run (takeRerun), at most `max` times per command per turn. A result for the same
 * command without a digest (it passes, or fails somewhere the parser can't place) ends it.
 */
export class FixLoop {
  private pending: { command: string; edited: boolean } | null = null;
  private readonly reruns = new Map<string, number>();
  private readonly blocked = new Set<string>();
  private noted = new Set<string>();

  constructor(readonly max = MAX_AUTO_RERUNS) {}

  /** A run_shell result: `digest` when it carried one. */
  noteShell(command: string, digest: boolean): void {
    if (digest) this.pending = { command, edited: false };
    else if (this.pending?.command === command) this.pending = null;
  }

  /** A write or edit finished (`ok`: it changed the file). */
  noteEdit(ok: boolean): void {
    if (ok && this.pending) this.pending.edited = true;
  }

  /** A failure is waiting for its fix (shown, nothing edited since). */
  awaitingFix(): boolean {
    return !!this.pending && !this.pending.edited && !this.blocked.has(this.pending.command);
  }

  /** The command to re-run now (counted), or null. */
  takeRerun(): string | null {
    const p = this.pending;
    if (!p || !p.edited || this.blocked.has(p.command)) return null;
    const n = this.reruns.get(p.command) ?? 0;
    if (n >= this.max) return null;
    this.reruns.set(p.command, n + 1);
    p.edited = false;
    return p.command;
  }

  /** Re-runs of `command` so far this turn. */
  count(command: string): number {
    return this.reruns.get(command) ?? 0;
  }

  /** The command can't run without asking (or the run refused it): no more automatic re-runs of it. */
  block(command: string): void {
    this.blocked.add(command);
  }

  /** The pending command hit the cap after an edit: true once, so the loop says so once. */
  capReached(): string | null {
    const p = this.pending;
    if (!p || !p.edited || this.blocked.has(p.command) || (this.reruns.get(p.command) ?? 0) < this.max || this.noted.has(p.command)) return null;
    this.noted.add(p.command);
    return p.command;
  }
}
