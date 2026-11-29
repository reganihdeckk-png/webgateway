# Cloudflare D1

The Worker uses the `DB` binding declared in the root `wrangler.toml`. The configured database is `yuss` with ID `fb7c3e0f-eab6-4bcf-8345-a7feb367aece`. This configuration does not prove that the remote database exists or that the current Cloudflare account is authorized to access it.

## Local validation
Run `npm install` and `npm run dbLocal` from the repository root to apply all migrations to a local D1 database. Migration `0004_baypay_wallet_ledger.sql` creates isolated wallet-account and double-entry ledger tables, provisions zero-balance wallets for existing users, and adds an idempotency key to deposit requests.

## Remote caution
Before using `npm run dbRemote`, authenticate Wrangler, verify the active account and exact database name/ID in the Cloudflare dashboard, inspect the existing remote schema and migration history, and take a backup. Do not apply a migration if `0004_baypay_wallet_ledger.sql` or its deposit idempotency column has already been applied outside Wrangler migration tracking. Remote migrations and Worker deployment have not been run from this project session.

External payment providers are not implemented or configured. Wallet transfers are internal only; deposit requests remain pending and do not credit balances. Keep real-money payments/withdrawals disabled until provider credentials, verified callbacks, reconciliation, KYC/KYB, security and compliance are complete.
