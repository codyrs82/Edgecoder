import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { BLE_PAIR_CODE_DOMAIN, blePairCode, blePairCodeRaw } from "../../src/mesh/ble/ble-pair-code.js";

// The iOS app checks the same fixture (BLEPairCodeVectorsTests.swift), so both show the same code.
const fixture = JSON.parse(readFileSync(new URL("./fixtures/ble-pair-code-vectors.json", import.meta.url), "utf8")) as {
  domain: string;
  vectors: Array<{ note: string; a: string; b: string; code: string }>;
};

describe("BLE pairing code (ble-pair-code-vectors.json)", () => {
  it("uses the fixture's domain", () => {
    expect(fixture.domain).toBe(BLE_PAIR_CODE_DOMAIN);
    expect(fixture.vectors.length).toBeGreaterThan(5);
  });

  for (const v of fixture.vectors) {
    it(`matches: ${v.note}`, () => {
      expect(blePairCode(v.a, v.b)).toBe(v.code);
      expect(blePairCode(v.b, v.a)).toBe(v.code);
      expect(v.code).toMatch(/^\d{3} \d{3}$/);
    });
  }

  it("is null for anything that isn't a seal key", () => {
    const k = Buffer.alloc(32, 1).toString("base64");
    expect(blePairCode(k, "short")).toBeNull();
    expect(blePairCode(undefined, k)).toBeNull();
    expect(blePairCodeRaw(Buffer.alloc(32, 1), Buffer.alloc(32, 2))).toBe(blePairCode(k, Buffer.alloc(32, 2).toString("base64")));
  });
});
