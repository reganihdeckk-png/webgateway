# Security baseline and release blockers

- Store password hashes using a modern password-hashing function; never store plaintext passwords.
- Store refresh tokens and merchant API keys only as hashes.
- Enforce authorization on every user, merchant and admin endpoint.
- Use idempotency keys and atomic, balanced double-entry ledger postings.
- Treat ledger entries as immutable; use compensating entries for reversals.
- Verify provider webhook signatures and event replay protection before processing events.
- Keep provider secrets in a secret manager, never in source control or client apps.
- Apply rate limits, request validation, audit logging, TLS, backups and monitoring.
- Complete independent security and compliance review before production.

The BAYPAY wallet uses immutable double-entry ledger rows, D1 batch transactions, database-level balance checks, per-user idempotency keys and non-negative user account constraints. Wallet transfers are internal only. Deposit requests remain pending and do not credit funds; external providers, withdrawal, merchant settlement, refund and reconciliation flows are not enabled. These safeguards do not replace production security review, provider verification or financial compliance.
