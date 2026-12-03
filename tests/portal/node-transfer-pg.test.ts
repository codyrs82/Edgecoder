// PortalStore.transferNodeEnrollment on a real Postgres (CI's service, or a local one via TEST_DATABASE_URL).
import pg from "pg";
import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { PortalStore } from "../../src/portal/store.js";

const PG_URL = process.env.TEST_DATABASE_URL;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

describe.skipIf(!PG_URL)("node transfer on Postgres", () => {
  it("moves only the proved row, replaces the token, writes one audit row; names follow the rules", async () => {
    const schema = `nt_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const admin = new pg.Pool({ connectionString: PG_URL, max: 1 });
    await admin.query(`CREATE SCHEMA ${schema}`);
    const pool = new pg.Pool({ connectionString: PG_URL, max: 4, options: `-c search_path=${schema}` });
    try {
      const store = new PortalStore(pool);
      await store.migrate();
      await store.upsertNodeEnrollment({ nodeId: "desk-1", nodeKind: "agent", ownerUserId: "u-old", ownerEmail: "old@x.io", registrationTokenHash: sha("old-token"), emailVerified: true });
      const base = { nodeId: "desk-1", fromUserId: "u-old", toUserId: "u-new", toEmail: "new@x.io", toEmailVerified: true, newTokenHash: sha("new-token"), oldOwnerHash: sha("u-old"), movedWithUnpaidEarnings: false };
      // A stale token or the wrong owner moves nothing and writes no audit row.
      expect(await store.transferNodeEnrollment({ ...base, fromTokenHash: sha("other"), transferId: "t0" })).toBeNull();
      expect(await store.transferNodeEnrollment({ ...base, fromUserId: "u-x", fromTokenHash: sha("old-token"), transferId: "t1" })).toBeNull();
      expect(await store.listNodeTransfers("desk-1")).toEqual([]);
      const moved = await store.transferNodeEnrollment({ ...base, fromTokenHash: sha("old-token"), transferId: "t2" });
      expect(moved).toMatchObject({ ownerUserId: "u-new", ownerEmail: "new@x.io", registrationTokenHash: sha("new-token"), nodeApproved: true, active: true });
      expect(await store.listNodesByOwner("u-old")).toEqual([]);
      expect((await store.listNodeTransfers("desk-1")).map((t) => [t.transferId, t.oldOwnerHash, t.newOwnerUserId])).toEqual([["t2", sha("u-old"), "u-new"]]);
      // The old token cannot move it again.
      expect(await store.transferNodeEnrollment({ ...base, fromTokenHash: sha("old-token"), transferId: "t3" })).toBeNull();
      expect(await store.getNodeMachineName("desk-1")).toEqual({ machineName: null, setBy: null });
      await store.setNodeMachineName("desk-1", "Codys-Mac-Studio-2", "computer");
      expect((await store.listNodesByOwner("u-new"))[0]).toMatchObject({ machineName: "Codys-Mac-Studio-2", machineNameSetBy: "computer" });
    } finally {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  });
});
