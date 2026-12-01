import { describe, expect, it } from "vitest";
import {
  buildFailureDigest,
  digestSummary,
  FAILURE_DIGEST_HEADER,
  FixLoop,
  hasFailureDigest,
  isLibraryPath,
  normalizePath,
  parseFailure,
  renderDigest,
  smallFixNudge,
  sourceContext,
  stripAnsi,
  truncateMiddle,
} from "../../src/common/failure-digest.js";

const ROOT = "/Users/dev/proj";

describe("parseFailure: tsc", () => {
  it("reads the plain format", () => {
    const out = [
      "src/math.ts(12,5): error TS2322: Type 'string' is not assignable to type 'number'.",
      "src/index.ts(3,10): error TS2305: Module '\"./math\"' has no exported member 'sub'.",
      "",
      "Found 2 errors in 2 files.",
    ].join("\n");
    const r = parseFailure(out, { command: "npx tsc --noEmit" });
    expect(r?.tool).toBe("tsc");
    expect(r?.locations[0]).toEqual({ file: "src/math.ts", line: 12, col: 5, message: "TS2322: Type 'string' is not assignable to type 'number'." });
    expect(r?.locations[1].file).toBe("src/index.ts");
  });

  it("reads the --pretty format with colours", () => {
    const out = "\x1b[96msrc/app.tsx\x1b[0m:\x1b[93m7\x1b[0m:\x1b[93m3\x1b[0m - \x1b[91merror\x1b[0m\x1b[90m TS2339: \x1b[0mProperty 'nme' does not exist on type 'User'.\n\n7   user.nme\n    ~~~~\n";
    const r = parseFailure(out, { command: "npm run typecheck" });
    expect(r?.tool).toBe("tsc");
    expect(r?.locations[0]).toMatchObject({ file: "src/app.tsx", line: 7, col: 3, message: "TS2339: Property 'nme' does not exist on type 'User'." });
  });

  it("makes absolute paths under the root relative", () => {
    const r = parseFailure(`${ROOT}/src/a.ts(1,1): error TS1005: ';' expected.`, { root: ROOT });
    expect(r?.locations[0].file).toBe("src/a.ts");
  });
});

describe("parseFailure: eslint", () => {
  const stylish = [
    "",
    `${ROOT}/src/util.js`,
    "   4:7   error    'unused' is assigned a value but never used  no-unused-vars",
    "  10:1   warning  Unexpected console statement                 no-console",
    "",
    `${ROOT}/src/b.js`,
    "  2:10  error  Parsing error: Unexpected token )",
    "",
    "✖ 3 problems (2 errors, 1 warning)",
  ].join("\n");

  it("reads errors from the stylish format, file by file", () => {
    const r = parseFailure(stylish, { command: "npx eslint src", root: ROOT });
    expect(r?.tool).toBe("eslint");
    expect(r?.locations).toEqual([
      { file: "src/util.js", line: 4, col: 7, message: "'unused' is assigned a value but never used (no-unused-vars)" },
      { file: "src/b.js", line: 2, col: 10, message: "Parsing error: Unexpected token )" },
    ]);
  });

  it("falls back to warnings when there are no errors (--max-warnings 0)", () => {
    const r = parseFailure(`${ROOT}/src/a.ts\n  3:1  warning  Unexpected console statement  no-console\n`, { command: "eslint --max-warnings 0 .", root: ROOT });
    expect(r?.locations[0]).toMatchObject({ file: "src/a.ts", line: 3, message: "Unexpected console statement (no-console)" });
  });
});

describe("parseFailure: vitest", () => {
  const out = [
    " ❯ tests/math.test.ts (2 tests | 1 failed) 4ms",
    "   × add > adds two numbers",
    "",
    "⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯",
    "",
    " FAIL  tests/math.test.ts > add > adds two numbers",
    "AssertionError: expected -1 to be 3 // Object.is equality",
    "",
    "- Expected",
    "+ Received",
    "",
    "- 3",
    "+ -1",
    "",
    " ❯ tests/math.test.ts:6:22",
    "      4| describe(\"add\", () => {",
    "      5|   it(\"adds two numbers\", () => {",
    "      6|     expect(add(1, 2)).toBe(3);",
    "       |                       ^",
    "      7|   });",
    "",
    "⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/1]⎯",
    "",
    " Test Files  1 failed (1)",
  ].join("\n");

  it("takes the FAIL block's error and its ❯ location", () => {
    const r = parseFailure(out, { command: "npx vitest run" });
    expect(r?.tool).toBe("vitest");
    expect(r?.locations[0]).toEqual({ file: "tests/math.test.ts", line: 6, col: 22, message: "AssertionError: expected -1 to be 3 // Object.is equality" });
  });

  it("takes a thrown error's frame in the source under test", () => {
    const thrown = [
      " FAIL  tests/user.test.ts > user > loads",
      "TypeError: Cannot read properties of undefined (reading 'name')",
      " ❯ getName src/user.ts:14:15",
      " ❯ tests/user.test.ts:9:12",
    ].join("\n");
    const r = parseFailure(thrown, { command: "npm test" });
    expect(r?.tool).toBe("vitest");
    expect(r?.locations[0]).toEqual({ file: "src/user.ts", line: 14, col: 15, message: "TypeError: Cannot read properties of undefined (reading 'name')" });
  });
});

describe("parseFailure: jest", () => {
  it("reads the ● block: message and first project frame", () => {
    const out = [
      " FAIL  src/sum.test.js",
      "  ● sum › adds 1 + 2 to equal 3",
      "",
      "    expect(received).toBe(expected) // Object.is equality",
      "",
      "    Expected: 3",
      "    Received: 4",
      "",
      "      3 | describe('sum', () => {",
      "      4 |   test('adds 1 + 2 to equal 3', () => {",
      "    > 5 |     expect(sum(1, 2)).toBe(3);",
      "        |                       ^",
      "",
      "      at Object.toBe (src/sum.test.js:5:23)",
      "      at Promise.then.completed (node_modules/jest-circus/build/utils.js:298:28)",
      "",
      "Tests:       1 failed, 1 total",
    ].join("\n");
    const r = parseFailure(out, { command: "npx jest" });
    expect(r?.tool).toBe("jest");
    expect(r?.locations[0]).toEqual({ file: "src/sum.test.js", line: 5, col: 23, message: "expect(received).toBe(expected) // Object.is equality" });
  });
});

describe("parseFailure: pytest", () => {
  it("reads the default long traceback (innermost ExcType line, first E line)", () => {
    const out = [
      "============================= test session starts ==============================",
      "collected 2 items",
      "",
      "tests/test_calc.py .F                                                    [100%]",
      "",
      "=================================== FAILURES ===================================",
      "_________________________________ test_divide __________________________________",
      "",
      "    def test_divide():",
      ">       assert divide(4, 0) == 0",
      "",
      "tests/test_calc.py:8: ",
      "_ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ ",
      "",
      "a = 4, b = 0",
      "",
      "    def divide(a, b):",
      ">       return a / b",
      "E       ZeroDivisionError: division by zero",
      "",
      "calc.py:3: ZeroDivisionError",
      "=========================== short test summary info ============================",
      "FAILED tests/test_calc.py::test_divide - ZeroDivisionError: division by zero",
      "========================= 1 failed, 1 passed in 0.03s ==========================",
    ].join("\n");
    const r = parseFailure(out, { command: "pytest" });
    expect(r?.tool).toBe("pytest");
    expect(r?.locations[0]).toEqual({ file: "calc.py", line: 3, message: "ZeroDivisionError: division by zero" });
  });

  it("reads an assertion failure", () => {
    const out = [
      "=================================== FAILURES ===================================",
      "___________________________________ test_add ___________________________________",
      "",
      "    def test_add():",
      ">       assert add(1, 2) == 4",
      "E       assert 3 == 4",
      "E        +  where 3 = add(1, 2)",
      "",
      "tests/test_math.py:5: AssertionError",
      "=========================== short test summary info ============================",
      "FAILED tests/test_math.py::test_add - assert 3 == 4",
    ].join("\n");
    const r = parseFailure(out, { command: "python -m pytest -q" });
    expect(r?.locations[0]).toEqual({ file: "tests/test_math.py", line: 5, message: "AssertionError: assert 3 == 4" });
  });

  it("reads --tb=short (last `in func` frame)", () => {
    const out = [
      "=================================== FAILURES ===================================",
      "___________________________________ test_add ___________________________________",
      "tests/test_math.py:5: in test_add",
      "    assert add(1, 2) == 4",
      "E   assert 3 == 4",
      "=========================== short test summary info ============================",
    ].join("\n");
    expect(parseFailure(out, { command: "pytest --tb=short" })?.locations[0]).toEqual({ file: "tests/test_math.py", line: 5, message: "assert 3 == 4" });
  });

  it("falls back to the summary with --tb=no", () => {
    const out = "=========================== short test summary info ============================\nFAILED tests/test_math.py::test_add - assert 3 == 4\n1 failed in 0.01s";
    expect(parseFailure(out, { command: "pytest --tb=no" })?.locations[0]).toMatchObject({ file: "tests/test_math.py", message: "assert 3 == 4" });
  });
});

describe("parseFailure: go", () => {
  it("reads a failing test", () => {
    const out = ["--- FAIL: TestAdd (0.00s)", "    math_test.go:9: Add(1, 2) = -1; want 3", "FAIL", "FAIL\texample.com/calc\t0.002s", "FAIL"].join("\n");
    const r = parseFailure(out, { command: "go test ./..." });
    expect(r?.tool).toBe("go");
    expect(r?.locations[0]).toEqual({ file: "math_test.go", line: 9, message: "Add(1, 2) = -1; want 3" });
  });

  it("reads a compile error", () => {
    const out = "# example.com/calc\n./math.go:5:9: undefined: sub\n./math.go:9:2: missing return\nFAIL\texample.com/calc [build failed]";
    const r = parseFailure(out, { command: "go test ./..." });
    expect(r?.locations[0]).toEqual({ file: "math.go", line: 5, col: 9, message: "undefined: sub" });
    expect(r?.locations).toHaveLength(2);
  });

  it("reads a panic's first project frame", () => {
    const out = [
      "panic: runtime error: index out of range [5] with length 3",
      "",
      "goroutine 1 [running]:",
      "main.get(...)",
      "\t/home/dev/proj/main.go:12",
      "main.main()",
      "\t/home/dev/proj/main.go:17 +0x1d",
      "exit status 2",
    ].join("\n");
    const r = parseFailure(out, { command: "go run .", root: "/home/dev/proj" });
    expect(r?.locations[0]).toEqual({ file: "main.go", line: 12, message: "panic: runtime error: index out of range [5] with length 3" });
  });
});

describe("parseFailure: cargo", () => {
  it("reads rustc errors and skips warnings", () => {
    const out = [
      "   Compiling calc v0.1.0 (/home/dev/calc)",
      "warning: unused variable: `y`",
      " --> src/lib.rs:2:9",
      "  |",
      "error[E0308]: mismatched types",
      " --> src/main.rs:4:18",
      "  |",
      "4 |     let x: i32 = \"a\";",
      "  |            ---   ^^^ expected `i32`, found `&str`",
      "",
      "error: could not compile `calc` (bin \"calc\") due to 1 previous error",
    ].join("\n");
    const r = parseFailure(out, { command: "cargo build" });
    expect(r?.tool).toBe("cargo");
    expect(r?.locations).toEqual([{ file: "src/main.rs", line: 4, col: 18, message: "E0308: mismatched types" }]);
  });

  it("reads a test panic (new and old formats)", () => {
    const fresh = "running 1 test\ntest tests::adds ... FAILED\n\n---- tests::adds stdout ----\nthread 'tests::adds' panicked at src/lib.rs:10:9:\nassertion `left == right` failed\n  left: 4\n right: 3\n";
    expect(parseFailure(fresh, { command: "cargo test" })?.locations[0]).toEqual({ file: "src/lib.rs", line: 10, col: 9, message: "panicked: assertion `left == right` failed" });
    const old = "thread 'main' panicked at 'called `Option::unwrap()` on a `None` value', src/main.rs:3:37";
    expect(parseFailure(old, { command: "cargo run" })?.locations[0]).toEqual({ file: "src/main.rs", line: 3, col: 37, message: "panicked: called `Option::unwrap()` on a `None` value" });
  });
});

describe("parseFailure: gcc / clang", () => {
  it("reads errors, not warnings or notes", () => {
    const out = [
      "src/main.c:3:10: warning: unused variable 'y' [-Wunused-variable]",
      "src/main.c:5:12: error: use of undeclared identifier 'z'",
      "    return z;",
      "           ^",
      "1 warning and 1 error generated.",
    ].join("\n");
    const r = parseFailure(out, { command: "make" });
    expect(r?.tool).toBe("gcc");
    expect(r?.locations).toEqual([{ file: "src/main.c", line: 5, col: 12, message: "use of undeclared identifier 'z'" }]);
  });
});

describe("parseFailure: Python tracebacks", () => {
  it("takes the innermost project frame and the exception line", () => {
    const out = [
      "Traceback (most recent call last):",
      `  File "${ROOT}/app.py", line 10, in <module>`,
      "    main()",
      `  File "${ROOT}/app.py", line 6, in main`,
      "    print(load()['name'])",
      `  File "${ROOT}/store.py", line 3, in load`,
      "    return json.loads(open('x.json').read())",
      '  File "/usr/lib/python3.12/json/__init__.py", line 346, in loads',
      "    return _default_decoder.decode(s)",
      "json.decoder.JSONDecodeError: Expecting value: line 1 column 1 (char 0)",
    ].join("\n");
    const r = parseFailure(out, { command: "python3 app.py", root: ROOT });
    expect(r?.tool).toBe("python");
    expect(r?.locations[0]).toEqual({ file: "store.py", line: 3, message: "json.decoder.JSONDecodeError: Expecting value: line 1 column 1 (char 0)" });
    expect(r?.locations.map((l) => l.file)).toContain("app.py");
  });

  it("reads a SyntaxError", () => {
    const out = ['  File "/srv/proj/calc.py", line 4', "    def add(a, b)", "                 ^", "SyntaxError: expected ':'"].join("\n");
    const r = parseFailure(out, { command: "python3 calc.py", root: "/srv/proj" });
    expect(r?.locations[0]).toEqual({ file: "calc.py", line: 4, message: "SyntaxError: expected ':'" });
  });

  it("uses the last traceback of a chained exception", () => {
    const out = [
      "Traceback (most recent call last):",
      '  File "a.py", line 2, in <module>',
      "KeyError: 'x'",
      "",
      "During handling of the above exception, another exception occurred:",
      "",
      "Traceback (most recent call last):",
      '  File "a.py", line 4, in <module>',
      "ValueError: bad",
    ].join("\n");
    expect(parseFailure(out, { command: "python a.py" })?.locations[0]).toEqual({ file: "a.py", line: 4, message: "ValueError: bad" });
  });
});

describe("parseFailure: Node", () => {
  it("reads an uncaught error's first project frame", () => {
    const out = [
      `${ROOT}/src/server.js:22`,
      "    throw new Error(`port ${port} is taken`);",
      "    ^",
      "",
      "Error: port 3000 is taken",
      `    at listen (${ROOT}/src/server.js:22:11)`,
      `    at Object.<anonymous> (${ROOT}/src/index.js:4:1)`,
      "    at Module._compile (node:internal/modules/cjs/loader:1256:14)",
      "",
      "Node.js v20.11.0",
    ].join("\n");
    const r = parseFailure(out, { command: "node src/index.js", root: ROOT });
    expect(r?.tool).toBe("node");
    expect(r?.locations[0]).toEqual({ file: "src/server.js", line: 22, message: "Error: port 3000 is taken" });
  });

  it("reads ESM file:// frames and skips node_modules", () => {
    const out = [
      "TypeError: Cannot read properties of null (reading 'id')",
      `    at handler (file://${ROOT}/node_modules/fw/index.js:10:3)`,
      `    at file://${ROOT}/src/routes.mjs:31:18`,
      "    at process.processTicksAndRejections (node:internal/process/task_queues:95:5)",
    ].join("\n");
    const r = parseFailure(out, { command: "node src/main.mjs", root: ROOT });
    expect(r?.locations[0]).toEqual({ file: "src/routes.mjs", line: 31, col: 18, message: "TypeError: Cannot read properties of null (reading 'id')" });
  });

  it("reads a SyntaxError header", () => {
    const out = [`${ROOT}/src/a.js:3`, "  return {", "         ^", "", "SyntaxError: Unexpected token '{'", "    at internalCompileFunction (node:internal/vm:76:18)"].join("\n");
    expect(parseFailure(out, { command: "node src/a.js", root: ROOT })?.locations[0]).toEqual({ file: "src/a.js", line: 3, message: "SyntaxError: Unexpected token '{'" });
  });
});

describe("parseFailure: generic and negatives", () => {
  it("reads `file:line:col: message`", () => {
    const r = parseFailure("lib/x.zig:12:5: error: expected ';' after statement", { command: "zig build" });
    expect(r?.tool).toBe("generic");
    expect(r?.locations[0]).toEqual({ file: "lib/x.zig", line: 12, col: 5, message: "expected ';' after statement" });
  });

  it("needs an error word when there's no column", () => {
    expect(parseFailure("README.md:3: some text", { command: "make docs" })).toBeNull();
    expect(parseFailure("config.yml:3: invalid key 'foo'", { command: "make check" })?.locations[0]).toMatchObject({ file: "config.yml", line: 3 });
  });

  it("never reads search output as a failure", () => {
    expect(parseFailure("src/a.ts:12:5: error handling here", { command: "grep -rn error src" })).toBeNull();
    expect(parseFailure("src/a.ts:12:5:const error = 1", { command: "rg --vimgrep error" })).toBeNull();
  });

  it("returns null for output without a place", () => {
    expect(parseFailure("npm ERR! missing script: tset", { command: "npm run tset" })).toBeNull();
    expect(parseFailure("", { command: "false" })).toBeNull();
  });
});

describe("helpers", () => {
  it("strips ANSI and normalizes paths", () => {
    expect(stripAnsi("\x1b[31mred\x1b[0m")).toBe("red");
    expect(normalizePath(`file://${ROOT}/src/a.ts`, ROOT)).toBe("src/a.ts");
    expect(normalizePath("./src/a.ts")).toBe("src/a.ts");
    expect(normalizePath("/elsewhere/a.ts", ROOT)).toBe("/elsewhere/a.ts");
  });

  it("knows library frames", () => {
    expect(isLibraryPath("node_modules/x/index.js")).toBe(true);
    expect(isLibraryPath("node:internal/modules/cjs/loader")).toBe(true);
    expect(isLibraryPath("/usr/lib/python3.12/json/__init__.py")).toBe(true);
    expect(isLibraryPath("src/a.ts")).toBe(false);
  });

  it("cuts long output in the middle", () => {
    const t = "a".repeat(50) + "b".repeat(50);
    const cut = truncateMiddle(t, 20);
    expect(cut.startsWith("a".repeat(8))).toBe(true);
    expect(cut.endsWith("b".repeat(12))).toBe(true);
    expect(cut).toContain("80 characters cut");
    expect(truncateMiddle("short", 20)).toBe("short");
  });

  it("gives source context around a line", () => {
    const src = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join("\n");
    expect(sourceContext(src, 1)).toEqual({ start: 1, lines: ["line 1", "line 2", "line 3", "line 4"] });
    expect(sourceContext(src, 5, 1)).toEqual({ start: 4, lines: ["line 4", "line 5", "line 6"] });
    expect(sourceContext(src, 99)).toBeUndefined();
  });
});

describe("buildFailureDigest and renderDigest", () => {
  const src = ["export function add(a: number, b: number): number {", "  return a - b;", "}", "", "export const x: number = 'a';"].join("\n");

  it("builds a digest with source context and renders it first-line-first", () => {
    const d = buildFailureDigest({
      command: "npx tsc --noEmit",
      exitCode: 2,
      output: "src/math.ts(5,14): error TS2322: Type 'string' is not assignable to type 'number'.",
      read: (f) => (f === "src/math.ts" ? src : null),
    });
    expect(d).not.toBeNull();
    const text = renderDigest(d!);
    expect(text.startsWith(FAILURE_DIGEST_HEADER)).toBe(true);
    expect(text).toContain("`npx tsc --noEmit` failed (exit 2) · tsc");
    expect(text).toContain("src/math.ts:5:14: TS2322");
    expect(text).toContain("> 5 | export const x: number = 'a';");
    expect(text).toContain("  2 |   return a - b;");
    // The caret under column 14.
    expect(text).toContain(`    | ${" ".repeat(13)}^`);
    expect(hasFailureDigest(`${text}\n\nraw`)).toBe(true);
    expect(digestSummary(d!)).toBe("tsc · src/math.ts:5:14 · TS2322: Type 'string' is not assignable to type 'number'.");
  });

  it("is null for a success, a timeout or an unreadable failure", () => {
    expect(buildFailureDigest({ command: "npm test", exitCode: 0, output: "src/a.ts(1,1): error TS1: x" })).toBeNull();
    expect(buildFailureDigest({ command: "npm test", exitCode: 137, timedOut: true, output: "src/a.ts(1,1): error TS1: x" })).toBeNull();
    expect(buildFailureDigest({ command: "npm test", exitCode: 1, output: "something went wrong" })).toBeNull();
  });

  it("survives a reader that throws", () => {
    const d = buildFailureDigest({ command: "tsc", exitCode: 1, output: "a.ts(1,1): error TS1: x", read: () => { throw new Error("EACCES"); } });
    expect(d?.context).toBeUndefined();
  });

  it("the nudge names the edit tool and the re-run", () => {
    const n = smallFixNudge({ locations: [{ file: "src/a.ts", line: 1, message: "x" }] }, { editTool: "edit_file", oldKey: "old_string", newKey: "new_string", rerun: true });
    expect(n).toContain("edit_file on src/a.ts with an exact old_string/new_string");
    expect(n).toContain("re-runs the same command");
  });
});

describe("FixLoop", () => {
  it("re-runs a failed command once per edit, at most max times", () => {
    const f = new FixLoop(2);
    f.noteShell("npm test", true);
    expect(f.awaitingFix()).toBe(true);
    expect(f.takeRerun()).toBeNull(); // no edit yet
    f.noteEdit(true);
    expect(f.awaitingFix()).toBe(false);
    expect(f.takeRerun()).toBe("npm test");
    expect(f.takeRerun()).toBeNull(); // needs another edit
    f.noteShell("npm test", true);
    f.noteEdit(true);
    expect(f.takeRerun()).toBe("npm test");
    f.noteShell("npm test", true);
    f.noteEdit(true);
    expect(f.takeRerun()).toBeNull(); // cap
    expect(f.capReached()).toBe("npm test");
    expect(f.capReached()).toBeNull(); // said once
  });

  it("a failed edit doesn't count and a clean result ends it", () => {
    const f = new FixLoop();
    f.noteShell("make", true);
    f.noteEdit(false);
    expect(f.takeRerun()).toBeNull();
    f.noteShell("make", false);
    f.noteEdit(true);
    expect(f.takeRerun()).toBeNull();
    expect(f.awaitingFix()).toBe(false);
  });

  it("a blocked command is never re-run", () => {
    const f = new FixLoop();
    f.noteShell("npm test", true);
    f.block("npm test");
    f.noteEdit(true);
    expect(f.takeRerun()).toBeNull();
    expect(f.awaitingFix()).toBe(false);
  });
});
