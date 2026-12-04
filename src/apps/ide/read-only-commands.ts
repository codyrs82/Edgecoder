// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Which commands only read (2026-12 agent takeover review, H1 / H2). A command judged "read" runs
 * with no prompt in every mode, Plan included, so its arguments are read option by option against
 * a per-program allowlist: an option that isn't listed (or a GNU-style abbreviation of one that runs
 * a program or writes a file: `--outp`, `--compress-prog`, `git grep --open-f`) makes the command
 * ask. Paths must stay inside the project and out of its git directory.
 *
 * The words must also mean the same to a shell as they do here (literalWords): no `$VAR`, no
 * backticks or backslashes, no unquoted globs, braces or `~`. A read is then run without a shell
 * at all (tool-executor.ts runReadPipeline), with git's own hardening.
 */

import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { classifyProjectPath, isWithin, realPathEscape } from "./tool-executor.js";

// ---------------------------------------------------------------------------
// Words a shell would expand
// ---------------------------------------------------------------------------

/**
 * Raw words of one command segment (quotes kept), split at unquoted whitespace; null on an
 * unterminated quote.
 */
export function rawWords(segment: string): string[] | null {
  const out: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  for (const ch of segment) {
    if (quote) {
      if (ch === quote) quote = null;
      cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur) out.push(cur);
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (quote) return null;
  if (cur) out.push(cur);
  return out;
}

/**
 * Why a raw word would be changed by the shell (expansion, globbing, escapes), or null when the
 * shell would pass it through as parseArgv reads it. `$?` (the last exit status) is allowed outside
 * single quotes: the read runner substitutes it itself.
 */
export function wordExpansion(word: string): string | null {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < word.length; i++) {
    const ch = word[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else if (ch === "$" && word[i + 1] === "?") return "`$?` inside single quotes";
      continue;
    }
    if (ch === "`") return "a backtick";
    if (ch === "\\") return "a backslash";
    if (ch === "$") {
      if (word[i + 1] === "?") {
        i++;
        continue;
      }
      return "a `$` expansion";
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "*" || ch === "?" || ch === "[" || ch === "]") return "a glob";
    if (ch === "{" || ch === "}") return "a brace expansion";
    if (ch === "~" && (i === 0 || word[i - 1] === "=" || word[i - 1] === ":")) return "a `~`";
    if (ch === "#" && i === 0) return "a comment";
  }
  return null;
}

/** The first expansion among a segment's raw words (null when every word is literal). */
export function segmentExpansion(segment: string, skip: (word: string) => boolean = () => false): string | null {
  const words = rawWords(segment);
  if (!words) return "an unterminated quote";
  for (const w of words) {
    if (skip(w)) continue;
    const why = wordExpansion(w);
    if (why) return why;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

/** True when `value` (an argument or an option's value) names a path outside the project. */
export function pathEscapes(value: string, root: string): boolean {
  if (!value || value === "-") return false;
  if (value.startsWith("~") || value.includes("$")) return true;
  const abs = resolve(root, value);
  if (!isWithin(root, abs)) return true;
  return realPathEscape(root, abs) !== null;
}

/** True when `value` names something inside the project's git directory (as written or through a symlink). */
export function pathInGitDir(value: string, root: string): boolean {
  if (!value || value === "-") return false;
  try {
    const abs = resolve(root, value);
    if (!isWithin(root, abs)) return false;
    let rootReal = root;
    try {
      rootReal = realpathSync(root);
    } catch {
      // the lexical check still applies
    }
    return classifyProjectPath(root, abs, rootReal) === "git_dir";
  } catch {
    return true;
  }
}

const pathOk = (v: string, root: string) => !pathEscapes(v, root) && !pathInGitDir(v, root);

// ---------------------------------------------------------------------------
// Per-program option allowlists
// ---------------------------------------------------------------------------

interface ProgramSpec {
  /** Short options that take no value. */
  flags?: string;
  /** Short options that take a value (attached `-n5` or the next word). */
  valued?: string;
  /** Long options that take no value. */
  long?: readonly string[];
  /** Long options with an optional `=value` only (`--color`, `--color=auto`). */
  longOptional?: readonly string[];
  /** Long options that take a value (`--lines=5` or `--lines 5`). */
  longValued?: readonly string[];
  /** Options whose value is a path (checked like an operand). */
  pathValued?: readonly string[];
  /** Options that give the pattern (so the first operand is a path, not the pattern). */
  patternOptions?: readonly string[];
  /** `-NUM` (head -5). */
  numeric?: boolean;
  /** Any option at all (programs with none that run, write or follow anything). */
  anyOption?: boolean;
  /** The first operand is a pattern, not a path (grep, rg). */
  patternFirst?: boolean;
  /** Operands are text (tr sets, echo words), not paths. */
  textOperands?: boolean;
  maxOperands?: number;
  /** Extra check of the operands. */
  operands?: (ops: string[]) => boolean;
}

const GREP: ProgramSpec = {
  // No -R (follows every symlink), no -S / -O / -p (BSD symlink following).
  flags: "EFGPHhiIlLnoqrsvwxcUZzabTuy",
  valued: "efmABCdD",
  long: [
    "--extended-regexp", "--fixed-strings", "--basic-regexp", "--perl-regexp", "--ignore-case", "--no-ignore-case", "--invert-match",
    "--word-regexp", "--line-regexp", "--count", "--files-with-matches", "--files-without-match", "--only-matching", "--quiet", "--silent",
    "--no-messages", "--byte-offset", "--with-filename", "--no-filename", "--line-number", "--line-buffered", "--text", "--recursive",
    "--null", "--null-data", "--initial-tab", "--binary",
  ],
  longOptional: ["--color", "--colour"],
  longValued: ["--regexp", "--file", "--max-count", "--after-context", "--before-context", "--context", "--include", "--exclude", "--exclude-dir", "--exclude-from", "--label", "--binary-files", "--directories", "--devices"],
  pathValued: ["-f", "--file", "--exclude-from"],
  patternOptions: ["-e", "-f", "--regexp", "--file"],
  patternFirst: true,
};

const SPECS: Record<string, ProgramSpec> = {
  ls: { anyOption: true },
  pwd: { flags: "LP", maxOperands: 0 },
  true: { anyOption: true, textOperands: true },
  echo: { anyOption: true, textOperands: true },
  whoami: { maxOperands: 0 },
  uname: { flags: "amnoprsvi", long: ["--all", "--kernel-name", "--nodename", "--kernel-release", "--kernel-version", "--machine", "--processor", "--hardware-platform", "--operating-system"], maxOperands: 0 },
  which: { flags: "as", textOperands: true, operands: (ops) => ops.every((o) => /^[A-Za-z0-9._+-]+$/.test(o)) },
  basename: { flags: "az", valued: "s", long: ["--multiple", "--zero"], longValued: ["--suffix"], textOperands: true },
  dirname: { flags: "z", long: ["--zero"], textOperands: true },
  realpath: { flags: "eEmqsLPz", long: ["--canonicalize-existing", "--canonicalize-missing", "--quiet", "--strip", "--no-symlinks", "--logical", "--physical", "--zero"], longValued: ["--relative-to", "--relative-base"], pathValued: ["--relative-to", "--relative-base"] },
  cat: { flags: "AbeEnstTuvl", long: ["--show-all", "--number-nonblank", "--number", "--squeeze-blank", "--show-ends", "--show-tabs", "--show-nonprinting"] },
  head: { flags: "qvz", valued: "nc", numeric: true, long: ["--quiet", "--silent", "--verbose", "--zero-terminated"], longValued: ["--lines", "--bytes"] },
  // No -f / -F (follow forever).
  tail: { flags: "qvzr", valued: "ncb", numeric: true, long: ["--quiet", "--silent", "--verbose", "--zero-terminated"], longValued: ["--lines", "--bytes"] },
  wc: { flags: "clmwL", long: ["--bytes", "--chars", "--lines", "--words", "--max-line-length"] },
  grep: GREP,
  egrep: GREP,
  fgrep: GREP,
  rg: {
    // No -L (follows symlinks), -z (runs decompression programs), --pre / --pre-glob / --hostname-bin.
    flags: "aiIcFHhilnNoqsSuUvVwxp0b",
    valued: "ABCefgmMrtTjEd",
    long: [
      "--files", "--hidden", "--no-hidden", "--no-ignore", "--no-ignore-vcs", "--no-ignore-dot", "--no-ignore-parent", "--no-ignore-global",
      "--no-ignore-exclude", "--no-ignore-files", "--line-number", "--no-line-number", "--column", "--no-column", "--json", "--count",
      "--count-matches", "--files-with-matches", "--files-without-match", "--fixed-strings", "--ignore-case", "--smart-case", "--case-sensitive",
      "--word-regexp", "--line-regexp", "--invert-match", "--only-matching", "--heading", "--no-heading", "--multiline", "--multiline-dotall",
      "--pcre2", "--null", "--trim", "--stats", "--quiet", "--vimgrep", "--with-filename", "--no-filename", "--text", "--unrestricted",
      "--no-messages", "--glob-case-insensitive", "--one-file-system", "--passthru", "--crlf", "--type-list", "--no-config", "--sort-files",
      "--pretty", "--byte-offset", "--binary", "--no-require-git", "--max-columns-preview", "--line-buffered", "--block-buffered", "--no-unicode",
    ],
    longValued: [
      "--glob", "--iglob", "--type", "--type-not", "--type-add", "--context", "--after-context", "--before-context", "--max-count", "--max-depth",
      "--replace", "--regexp", "--file", "--ignore-file", "--encoding", "--sort", "--sortr", "--max-columns", "--max-filesize", "--threads",
      "--color", "--colors", "--path-separator", "--context-separator", "--field-match-separator",
    ],
    pathValued: ["-f", "--file", "--ignore-file"],
    patternOptions: ["-e", "-f", "--regexp", "--file", "--files", "--type-list"],
    patternFirst: true,
  },
  // No -L (follow), -l (follow), -o (writes a file), -H / -R (writes 00Tree.html into every folder), --fromfile.
  tree: {
    flags: "adfisughDpnCFQNrtcvUxAJX",
    valued: "LPI",
    long: ["--noreport", "--dirsfirst", "--filesfirst", "--gitignore", "--prune", "--du", "--matchdirs", "--ignore-case", "--si", "--inodes", "--device"],
    longValued: ["--filelimit", "--charset", "--sort"],
  },
  stat: { flags: "LFlnqrsx", valued: "fct", long: ["--dereference", "--file-system", "--terse"], longValued: ["--format", "--printf"] },
  // No -C / --compile (writes a .mgc file), -m (loads magic), -f (reads names), -z / -Z (decompress programs).
  file: { flags: "bhiIkLNnrs0p", long: ["--brief", "--mime", "--mime-type", "--mime-encoding", "--dereference", "--no-dereference", "--keep-going", "--raw", "--no-pad", "--special-files"] },
  du: { flags: "achkmgsxAb0", valued: "dBIt", long: ["--summarize", "--human-readable", "--all", "--total", "--apparent-size", "--si", "--bytes", "--one-file-system"], longValued: ["--max-depth", "--exclude", "--block-size", "--threshold"] },
  df: { flags: "ahHiklmgPT", long: ["--human-readable", "--si", "--total", "--local", "--portability", "--print-type", "--inodes", "--all"] },
  // No -o / -T / --compress-program / --random-source / --files0-from.
  sort: {
    flags: "bdfgiMhnRrsuVczmC",
    valued: "ktS",
    long: [
      "--ignore-leading-blanks", "--dictionary-order", "--ignore-case", "--general-numeric-sort", "--ignore-nonprinting", "--month-sort",
      "--human-numeric-sort", "--numeric-sort", "--random-sort", "--reverse", "--version-sort", "--stable", "--unique", "--merge", "--zero-terminated",
    ],
    longOptional: ["--check"],
    longValued: ["--key", "--field-separator", "--buffer-size", "--parallel", "--sort"],
  },
  // A second operand is uniq's OUTPUT file.
  uniq: { flags: "cdDuiz", valued: "fsw", long: ["--count", "--repeated", "--unique", "--ignore-case", "--zero-terminated"], longOptional: ["--all-repeated", "--group"], longValued: ["--skip-fields", "--skip-chars", "--check-chars"], maxOperands: 1 },
  cut: { flags: "snwz", valued: "bcfd", long: ["--complement", "--only-delimited", "--zero-terminated"], longValued: ["--bytes", "--characters", "--fields", "--delimiter", "--output-delimiter"] },
  tr: { flags: "cCdsu", textOperands: true, maxOperands: 2 },
  nl: { flags: "p", valued: "bdfhilnsvw" },
  // No -l / --paginate (runs pr), --to-file / --from-file.
  diff: {
    flags: "abBcdeEfHiNnpPqrsStTuwy",
    valued: "CUDxXILWF",
    long: [
      "--brief", "--recursive", "--new-file", "--unidirectional-new-file", "--text", "--ignore-all-space", "--ignore-space-change", "--ignore-blank-lines",
      "--ignore-case", "--side-by-side", "--report-identical-files", "--strip-trailing-cr", "--minimal", "--suppress-common-lines", "--left-column",
      "--expand-tabs", "--initial-tab", "--normal", "--speed-large-files", "--ignore-tab-expansion", "--ignore-trailing-space", "--no-dereference",
      "--suppress-blank-empty", "--show-c-function",
    ],
    longOptional: ["--unified", "--context", "--color"],
    longValued: ["--exclude", "--exclude-from", "--label", "--width", "--ignore-matching-lines", "--ifdef", "--show-function-line", "--tabsize"],
    pathValued: ["-X", "--exclude-from"],
  },
  cmp: { flags: "blsz", valued: "in", long: ["--print-bytes", "--verbose", "--quiet", "--silent", "--zero-terminated"], longValued: ["--ignore-initial", "--bytes"] },
};

/** Programs whose job is only to read (each checked by its spec, find, date or git below). */
export const READ_ONLY_PROGRAMS: ReadonlySet<string> = new Set([...Object.keys(SPECS), "find", "date", "git"]);

function checkSpec(args: string[], spec: ProgramSpec, root: string): boolean {
  const operands: string[] = [];
  let patternGiven = false;
  let endOptions = false;
  const value = (name: string, v: string): boolean => {
    if (spec.patternOptions?.includes(name)) patternGiven = true;
    return !spec.pathValued?.includes(name) || pathOk(v, root);
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (endOptions || a === "-" || !a.startsWith("-")) {
      operands.push(a);
      continue;
    }
    if (a === "--") {
      endOptions = true;
      continue;
    }
    if (spec.anyOption) {
      // Programs with no option that runs, writes or follows anything; a value is still a path.
      const v = a.includes("=") ? a.slice(a.indexOf("=") + 1) : "";
      if (v && !spec.textOperands && !pathOk(v, root)) return false;
      continue;
    }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const name = eq < 0 ? a : a.slice(0, eq);
      if (spec.long?.includes(name)) {
        if (eq >= 0) return false;
        if (spec.patternOptions?.includes(name)) patternGiven = true;
        continue;
      }
      if (spec.longOptional?.includes(name)) continue;
      if (spec.longValued?.includes(name)) {
        let v = eq < 0 ? undefined : a.slice(eq + 1);
        if (v === undefined) {
          v = args[++i];
          if (v === undefined) return false;
        }
        if (!value(name, v)) return false;
        continue;
      }
      return false;
    }
    if (spec.numeric && /^-\d+$/.test(a)) continue;
    for (let j = 1; j < a.length; j++) {
      const c = a[j];
      if (spec.flags?.includes(c)) continue;
      if (spec.valued?.includes(c)) {
        let v = a.slice(j + 1);
        if (!v) {
          v = args[++i];
          if (v === undefined) return false;
        }
        if (!value(`-${c}`, v)) return false;
        break;
      }
      return false;
    }
  }
  if (spec.patternFirst && !patternGiven) operands.shift();
  if (spec.maxOperands !== undefined && operands.length > spec.maxOperands) return false;
  if (spec.operands && !spec.operands(operands)) return false;
  if (!spec.textOperands && operands.some((o) => !pathOk(o, root))) return false;
  return true;
}

/** find: paths, then an expression of tests only (no -exec / -ok / -delete / -fprint / -fls, no symlink following). */
const FIND_LEADING = new Set(["-P", "-E", "-s", "-x", "-d", "-X"]);
const FIND_NOARG = new Set(["-print", "-print0", "-prune", "-not", "!", "-o", "-or", "-a", "-and", "(", ")", ",", "-depth", "-xdev", "-mount", "-empty", "-readable", "-writable", "-executable", "-true", "-false", "-quit", "-ls", "-nouser", "-nogroup", "-daystart", "-noleaf", "-d"]);
const FIND_ARG = new Set(["-name", "-iname", "-path", "-ipath", "-wholename", "-iwholename", "-regex", "-iregex", "-type", "-xtype", "-maxdepth", "-mindepth", "-mtime", "-mmin", "-atime", "-amin", "-ctime", "-cmin", "-Btime", "-Bmin", "-size", "-perm", "-user", "-group", "-uid", "-gid", "-links", "-inum", "-lname", "-ilname", "-printf", "-regextype", "-fstype"]);
const FIND_PATH_ARG = new Set(["-newer", "-anewer", "-cnewer", "-samefile"]);

function findReadOnly(args: string[], root: string): boolean {
  let i = 0;
  while (i < args.length && FIND_LEADING.has(args[i])) i++;
  while (i < args.length && !args[i].startsWith("-") && !["(", ")", "!", ","].includes(args[i])) {
    if (!pathOk(args[i], root)) return false;
    i++;
  }
  for (; i < args.length; i++) {
    const a = args[i];
    if (FIND_NOARG.has(a)) continue;
    if (FIND_ARG.has(a)) {
      if (++i >= args.length) return false;
      continue;
    }
    const newerXY = /^-newer[aBcm]([aBcmt])$/.exec(a);
    if (FIND_PATH_ARG.has(a) || newerXY) {
      if (++i >= args.length) return false;
      if (newerXY?.[1] !== "t" && !pathOk(args[i], root)) return false;
      continue;
    }
    return false;
  }
  return true;
}

/** date: display only (no -s / -d / -f / -v / a time operand that sets the clock). */
function dateReadOnly(args: string[], root: string): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (/^\+/.test(a)) continue;
    if (/^-[uR]+$/.test(a) || /^-I(date|hours|minutes|seconds|ns)?$/.test(a)) continue;
    if (["--utc", "--universal", "--rfc-email", "--rfc-2822", "--iso-8601"].includes(a) || /^--(iso-8601|rfc-3339)=[a-z]+$/.test(a)) continue;
    if (a === "-r") {
      const v = args[++i];
      if (v === undefined || (!/^\d+$/.test(v) && !pathOk(v, root))) return false;
      continue;
    }
    return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// git
// ---------------------------------------------------------------------------

/** git subcommands that only read. */
export const GIT_READ_SUBCOMMANDS: ReadonlySet<string> = new Set(["status", "diff", "log", "show", "rev-parse", "rev-list", "merge-base", "show-ref", "for-each-ref", "ls-tree", "name-rev", "ls-files", "blame", "branch", "remote", "describe", "shortlog", "grep"]);
/** Options before the subcommand that change nothing but output. */
const GIT_GLOBAL_OK = new Set(["--no-pager", "-P", "--no-optional-locks", "--literal-pathspecs", "--glob-pathspecs", "--noglob-pathspecs", "--icase-pathspecs", "--no-replace-objects"]);
/**
 * Long options that run a program, write a file or point git elsewhere. git accepts any unambiguous
 * abbreviation (`--outp`, `--ext`, `--open-f`), so a word that is a prefix of one of these is refused
 * too, unless it is itself a real option (`--text`).
 */
const GIT_DENY_LONG = ["--output", "--ext-diff", "--textconv", "--open-files-in-pager", "--exec", "--upload-pack", "--receive-pack", "--paginate", "--git-dir", "--work-tree", "--exec-path", "--config-env", "--namespace", "--super-prefix"];
const GIT_EXACT_OK = new Set(["--text"]);
const GIT_BRANCH_READ_FLAGS = new Set(["-a", "-r", "-v", "-vv", "--list", "--all", "--remotes", "--show-current", "--merged", "--no-merged", "--contains"]);

function gitDenied(word: string): boolean {
  if (word.startsWith("--")) {
    const name = word.split("=")[0];
    if (name === "--" || GIT_EXACT_OK.has(name)) return false;
    return name.length >= 3 && GIT_DENY_LONG.some((d) => d.startsWith(name));
  }
  // -O<program> / --open-files-in-pager (git grep), -O<orderfile> (diff): in any cluster.
  return /^-[A-Za-z0-9]*O/.test(word);
}

/** `git <args>` only reads: a read-only subcommand with no option that runs, writes or reads outside the project. */
export function gitReadOnly(args: string[], root: string): boolean {
  let i = 0;
  while (i < args.length && args[i].startsWith("-")) {
    if (!GIT_GLOBAL_OK.has(args[i])) return false;
    i++;
  }
  const sub = args[i] ?? "";
  let rest = args.slice(i + 1);
  if (sub === "stash") {
    if (!["list", "show"].includes(rest[0] ?? "")) return false;
    rest = rest.slice(1);
  } else if (!GIT_READ_SUBCOMMANDS.has(sub)) return false;
  if (sub === "branch" && rest.some((a) => !GIT_BRANCH_READ_FLAGS.has(a))) return false;
  if (sub === "remote" && !(rest.length === 0 || (rest.length === 1 && ["-v", "--verbose"].includes(rest[0])))) return false;
  let afterDashDash = false;
  for (const a of rest) {
    if (a === "--") {
      afterDashDash = true;
      continue;
    }
    if (!afterDashDash && a.startsWith("-")) {
      if (gitDenied(a)) return false;
      const v = a.includes("=") ? a.slice(a.indexOf("=") + 1) : "";
      if (v && (v.includes("/") || v.startsWith(".") || v.startsWith("~")) && !pathOk(v, root)) return false;
      continue;
    }
    if (!pathOk(a, root)) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// One command
// ---------------------------------------------------------------------------

/** `command -v name` / `command -V name`: looks a program up, runs nothing. */
export function isCommandLookup(argv: string[]): boolean {
  return argv[0] === "command" && (argv[1] === "-v" || argv[1] === "-V") && argv.length >= 3 && argv.slice(2).every((n) => /^[A-Za-z0-9._+-]+$/.test(n));
}

/** True when argv (already split, no variable assignments or wrappers) only reads inside the project. */
export function readOnlyArgv(argv: string[], root: string): boolean {
  const [bin, ...args] = argv;
  if (!bin || bin.includes("/")) return false;
  if (isCommandLookup(argv)) return true;
  if (bin === "git") return gitReadOnly(args, root);
  if (bin === "find") return findReadOnly(args, root);
  if (bin === "date") return dateReadOnly(args, root);
  const spec = Object.hasOwn(SPECS, bin) ? SPECS[bin] : undefined;
  return spec ? checkSpec(args, spec, root) : false;
}
