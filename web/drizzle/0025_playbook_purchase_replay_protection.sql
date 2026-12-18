-- Add paymentTokenDigest column and partial unique indexes on txHash and
-- paymentTokenDigest to prevent playbook purchase replay attacks and enforce
-- single-settlement uniqueness at the database layer.
ALTER TABLE "tls_playbook_purchases"
  ADD COLUMN IF NOT EXISTS "paymentTokenDigest" text;

CREATE UNIQUE INDEX IF NOT EXISTS "tls_playbook_purchases_txHash_unique"
  ON "tls_playbook_purchases" ("txHash")
  WHERE "txHash" IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS "tls_playbook_purchases_paymentTokenDigest_unique"
  ON "tls_playbook_purchases" ("paymentTokenDigest")
  WHERE "paymentTokenDigest" IS NOT NULL;
