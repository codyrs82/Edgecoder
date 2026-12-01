# Database migrations (coordinator Postgres)

`PostgresStore.migrate()` runs `SCHEMA_SQL` (`src/db/postgres.ts`) on every start. The script is
idempotent: tables and indexes use `IF NOT EXISTS`, and each type change is wrapped in a `DO` block
that checks `information_schema` first. It is sent as one statement batch, so Postgres runs it as a
single implicit transaction.

## Concurrent starts

The first statement is `SELECT pg_advisory_xact_lock(<SCHEMA_LOCK_NAMESPACE>, <SCHEMA_LOCK_KEY>)`
(`0x45430000`, `1`). If several instances start at once (rolling deploy, scaled replicas), each
`migrate()` waits for the one in progress to commit, then finds nothing left to do. The lock is
released automatically when the transaction ends, including on error or a dropped connection. It
blocks only other `migrate()` calls, not normal queries. Do not add `BEGIN`/`COMMIT` or
`CREATE INDEX CONCURRENTLY` to `SCHEMA_SQL`: they would break the single transaction.

## #108: `credit_transactions.credits` to `NUMERIC(30, 6)`

| | |
|---|---|
| Runs when | the column is not yet `NUMERIC(30, 6)` (for example `DOUBLE PRECISION`) |
| Statement | `ALTER TABLE credit_transactions ALTER COLUMN credits TYPE NUMERIC(30, 6) USING round(credits::numeric, 6)` |
| Table lock | `ACCESS EXCLUSIVE` on `credit_transactions` for the whole migration transaction. The table is rewritten, and its indexes (`idx_credit_transactions_account`, `idx_credit_tx_credit_purchase_once`) are rebuilt. Reads and writes of credits block until it commits. |
| Duration | proportional to the table size. Expect seconds per million rows; on large tables, schedule a quiet window. |
| Data change | values are rounded to 6 decimals, which removes float artefacts (`0.30000000000000004` becomes `0.300000`). Amounts are written with at most 3 decimals, so no real precision is lost. |
| Dependent views | **none ship with EdgeCoder.** Postgres refuses to change the type of a column that a view or rule uses (`cannot alter type of a column used by a view or rule`). If you created your own views on `credit_transactions`, drop them before upgrading and recreate them afterwards. Find them with the query below. |
| Rollback | `ALTER TABLE credit_transactions ALTER COLUMN credits TYPE DOUBLE PRECISION` (same lock). |

After the migration, new writes are rounded to 6 decimals by the column type. The application also
rounds (`roundCredits`) and rejects amounts that round to 0.

```sql
-- Views and rules that depend on credit_transactions (run before upgrading)
SELECT DISTINCT v.oid::regclass AS dependent_view
FROM pg_depend d
JOIN pg_rewrite r ON r.oid = d.objid
JOIN pg_class v ON v.oid = r.ev_class
WHERE d.refobjid = 'credit_transactions'::regclass
  AND d.classid = 'pg_rewrite'::regclass
  AND v.oid <> d.refobjid;
```

## Plans: `credit_transactions.bucket` and `expires_at_ms`

| | |
|---|---|
| Statements | `ALTER TABLE credit_transactions ADD COLUMN IF NOT EXISTS bucket TEXT NOT NULL DEFAULT 'bought'`; `ADD COLUMN IF NOT EXISTS expires_at_ms BIGINT`; `CREATE INDEX IF NOT EXISTS idx_credit_tx_plan ON credit_transactions (account_id) WHERE bucket = 'plan'` |
| Table lock | The two columns are catalog-only changes (a constant default needs no rewrite on Postgres 11+): a brief `ACCESS EXCLUSIVE`. The index build takes a `SHARE` lock: writes of credits wait while it scans the table (reads do not). Expect about a second per few million rows. |
| Data change | none: every existing row reads as `bought` (never expires); `expires_at_ms` is set only on plan grant rows written from now on. |
| Rollback | `DROP INDEX idx_credit_tx_plan; ALTER TABLE credit_transactions DROP COLUMN expires_at_ms, DROP COLUMN bucket;` Only before any plan grant was written: afterwards the plan rows would count as bought cSats. |

Rules in `src/db/plan-ledger.ts` and docs/economy-math.md ("Plan cSats and bought cSats").

## #153: `payment_intents.quoted_credits` to `NUMERIC(30, 6)`

Same pattern as above: `ALTER TABLE payment_intents ALTER COLUMN quoted_credits TYPE NUMERIC(30, 6)
USING round(quoted_credits::numeric, 6)`, run only while the column isn't `NUMERIC(30, 6)`.

- **Lock:** `ACCESS EXCLUSIVE` on `payment_intents` while the table is rewritten. Its indexes,
  including `idx_payment_intents_payment_hash`, are rebuilt. Payment creation and settlement block
  until it commits.
- **Dependent views:** none ship with EdgeCoder. To check for your own, run the query above with
  `'payment_intents'::regclass`.
- **Rollback:** `... TYPE DOUBLE PRECISION`.

### `coordinator_earnings_projection.total_credits` to `NUMERIC(30, 6)` (#153)

Same pattern again: `ALTER TABLE coordinator_earnings_projection ALTER COLUMN total_credits TYPE
NUMERIC(30, 6) USING round(total_credits::numeric, 6)`, run only while the column isn't
`NUMERIC(30, 6)`. Writes round the increment to 6 decimals before adding it.

- **Lock:** `ACCESS EXCLUSIVE` on `coordinator_earnings_projection` while the table is rewritten.
  It holds one row per account, so the rewrite is short. Earnings accrual blocks until it commits.
- **Dependent views:** none ship with EdgeCoder. To check for your own, run the query above with
  `'coordinator_earnings_projection'::regclass`.
- **Rollback:** `... TYPE DOUBLE PRECISION`.

## Host tax info: `portal_tax_profiles` (portal Postgres)

Not part of the coordinator's `SCHEMA_SQL`: the portal runs it from `PortalStore.migrate()`
(`migrateTaxProfiles`, `src/portal/tax/store.ts`). **Needs the owner's approval before merge.**

| | |
|---|---|
| Statements | `CREATE TABLE IF NOT EXISTS portal_tax_profiles (profile_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, form_type TEXT NOT NULL, form_version TEXT NOT NULL, us_person BOOLEAN NOT NULL, entity_type TEXT NOT NULL, tax_country TEXT NOT NULL, tin_kind TEXT NOT NULL, tin_last4 TEXT, sealed_details TEXT NOT NULL, signed_at_ms BIGINT NOT NULL, signature_ip_hash TEXT NOT NULL, expires_at_ms BIGINT, superseded_at_ms BIGINT, account_deleted_at_ms BIGINT, retain_until_ms BIGINT, created_at_ms BIGINT NOT NULL)`; `CREATE INDEX IF NOT EXISTS portal_tax_profiles_user_idx ON portal_tax_profiles (user_id, created_at_ms DESC)` |
| Table lock | A new, empty table and its index: no lock on any existing table. |
| Data change | none to existing data. Rows are written only when a host submits tax info (`PUT /portal/api/tax/profile`), and need `TAX_INFO_KEY`. |
| Deletion | Account deletion marks the account's rows (`account_deleted_at_ms`, `retain_until_ms` = deletion + 7 years) instead of deleting them; a daily sweep deletes rows past `retain_until_ms` ([host-tax-info.md](host-tax-info.md#retention-7-years)). |
| Rollback | `DROP TABLE portal_tax_profiles;` (drops its index). Only while it holds no forms you must keep: the rows are tax records with 7-year retention. |
