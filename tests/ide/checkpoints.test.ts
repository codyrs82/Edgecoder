import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CheckpointStore } from "../../src/apps/ide/checkpoints.js";

let root: string;
const TURN = "6f1d2c3b-0000-4000-8000-000000000001";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ckpt-"));
  writeFileSync(join(root, "a.txt"), "one\n");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("CheckpointStore", () => {
  it("keeps each file's original from before the turn's first write, and reports the diff", () => {
    const store = new CheckpointStore();
    store.begin(TURN, root);
    expect(store.capture(TURN, "a.txt")).toBe("a.txt");
    writeFileSync(join(root, "a.txt"), "two\n");
    // A second write in the same turn keeps the first original.
    store.capture(TURN, "./a.txt");
    writeFileSync(join(root, "a.txt"), "three\n");
    expect(store.capture(TURN, "new/b.txt")).toBe("new/b.txt");
    writeFileSync(join(root, "c.txt"), "untracked\n");
    expect(store.capture(TURN, "../escape.txt")).toBeNull();
    mkdirSync(join(root, "new"));
    writeFileSync(join(root, "new", "b.txt"), "created\n");
    expect(store.changes(TURN)).toEqual([
      { path: "a.txt", before: "one\n", after: "three\n" },
      { path: "new/b.txt", before: null, after: "created\n" },
    ]);
  });

  it("reverts one file or the whole turn, deleting files the turn created", () => {
    const store = new CheckpointStore();
    store.begin(TURN, root);
    store.capture(TURN, "a.txt");
    store.capture(TURN, "b.txt");
    writeFileSync(join(root, "a.txt"), "changed\n");
    writeFileSync(join(root, "b.txt"), "created\n");
    expect(store.revert(TURN, ["b.txt"])).toEqual(["b.txt"]);
    expect(existsSync(join(root, "b.txt"))).toBe(false);
    expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("changed\n");
    expect(store.revert(TURN)).toEqual(["a.txt", "b.txt"]);
    expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("one\n");
    expect(store.changes(TURN)).toEqual([]);
  });

  it("knows nothing of unknown turns", () => {
    const store = new CheckpointStore();
    expect(store.changes(TURN)).toBeNull();
    expect(store.revert(TURN)).toBeNull();
    expect(store.capture(TURN, "a.txt")).toBeNull();
  });
});

describe("turn ids", () => {
  it("accepts a chat turn's UUID and a bot run's id (its turn id), and nothing else", async () => {
    const { isTurnId } = await import("../../src/apps/ide/checkpoints.js");
    expect(isTurnId("0b5c2a1e-6f1d-4a33-9a0e-2f4c3b1d9e77")).toBe(true);
    expect(isTurnId("run_76eb1886")).toBe(true);
    for (const bad of ["", "run_", "run_../x", "../etc", "inf-1-abc", "x".repeat(200), 5, null]) expect(isTurnId(bad)).toBe(false);
  });
});

describe("CheckpointStore on disk", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ckpt-dir-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("a new store (the agent restarted) still reviews and undoes a saved turn", () => {
    const first = new CheckpointStore({ dir });
    first.begin(TURN, root);
    first.capture(TURN, "a.txt");
    first.capture(TURN, "b.txt");
    writeFileSync(join(root, "a.txt"), "changed\n");
    writeFileSync(join(root, "b.txt"), "created\n");
    if (process.platform !== "win32") expect(statSync(join(dir, `${TURN}.json`)).mode & 0o777).toBe(0o600);

    const after = new CheckpointStore({ dir });
    expect(after.changes(TURN)).toEqual([
      { path: "a.txt", before: "one\n", after: "changed\n" },
      { path: "b.txt", before: null, after: "created\n" },
    ]);
    expect(after.revert(TURN)).toEqual(["a.txt", "b.txt"]);
    expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("one\n");
    expect(existsSync(join(root, "b.txt"))).toBe(false);
  });

  it("forgets saved turns past their age and keeps at most MAX_DISK_TURNS", async () => {
    const { MAX_AGE_MS, MAX_DISK_TURNS } = await import("../../src/apps/ide/checkpoints.js");
    const store = new CheckpointStore({ dir });
    store.begin(TURN, root);
    store.capture(TURN, "a.txt");
    // Read later than its age allows: gone, and that start removed the file.
    const later = Date.now() + MAX_AGE_MS + 60_000;
    expect(new CheckpointStore({ dir, now: () => later }).changes(TURN)).toBeNull();
    expect(existsSync(join(dir, `${TURN}.json`))).toBe(false);

    for (let i = 0; i < MAX_DISK_TURNS + 5; i++) writeFileSync(join(dir, `00000000-0000-4000-8000-${String(i).padStart(12, "0")}.json`), "{}");
    new CheckpointStore({ dir });
    expect(readdirSync(dir).length).toBe(MAX_DISK_TURNS);
  });

  it("keeps a turn too large for the disk in memory only", async () => {
    const { MAX_TURN_BYTES } = await import("../../src/apps/ide/checkpoints.js");
    const store = new CheckpointStore({ dir });
    store.begin(TURN, root);
    const chunk = "x".repeat(900_000);
    const n = Math.ceil(MAX_TURN_BYTES / chunk.length) + 1;
    for (let i = 0; i < n; i++) {
      writeFileSync(join(root, `big${i}.txt`), chunk);
      store.capture(TURN, `big${i}.txt`);
    }
    expect(existsSync(join(dir, `${TURN}.json`))).toBe(false);
    expect(store.changes(TURN)).toEqual([]);
  });
});
