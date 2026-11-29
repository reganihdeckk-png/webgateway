# GLASSY STORE API

Base URL is the deployed Cloudflare Worker URL. All responses are JSON and use `{ success, data?, message? }`.

## Public routes

- `GET /api/health` — service health and supplier integration readiness.
- `GET /api/categories` — active catalog categories.
- `GET /api/products?page=1&limit=20&category=capcut&q=...` — paginated available products from D1.
- `GET /api/products/:slug` — available product detail.

## Authentication

All passwords are hashed server-side using PBKDF2-HMAC-SHA-256 with a unique random salt. Session tokens are random opaque values; only SHA-256 token hashes are stored in D1. The browser cookie is HttpOnly, SameSite=Lax, and Secure on HTTPS.

- `POST /api/auth/register` — JSON `{ name, email, password }`; password must be at least 10 characters. New accounts receive member role only.
- `POST /api/auth/login` — JSON `{ email, password }`; sets the session cookie.
- `GET /api/auth/me` — current session user.
- `POST /api/auth/logout` — revokes current session.

Configure `ALLOWED_ORIGIN` to the exact storefront origin, e.g. `https://store.example.com`. Credentialed CORS is only emitted for that exact origin. For local development use `http://localhost:3000`.

Login and registration attempts are rate-limited by a one-way hash of the email address. Configure edge/WAF rate limiting as an additional production control.

## Admin

- `GET /api/admin/overview` — admin-only aggregate counts. There is intentionally no public route to grant admin role; provision the first admin through a controlled database operation and audit that action.

## BAYPAY wallet

These endpoints use the existing GLASSY STORE cookie session and the same D1 `users` table. Wallet balances and ledger records are stored in `baypay_*` tables so they do not collide with the store's existing `wallet_ledger`.

- `GET /api/wallet/balance` — authenticated user's IDR balance in integer Rupiah (`balance_minor`).
- `GET /api/wallet/transactions?page=1&limit=20` — completed immutable ledger entries for the authenticated wallet.
- `POST /api/wallet/transfers` — internal transfer by recipient email. Send `Idempotency-Key` and JSON `{ "recipient_email": "user@example.com", "amount_minor": 10000, "password": "account-password", "note": "optional" }`. The current account password is required for step-up confirmation and failed confirmations are rate-limited. Amount is an integer Rupiah value, minimum Rp1.000 and maximum Rp50.000.000. Entries are committed as balanced debit/credit rows; wallet balance constraints reject overdrafts.
- `POST /api/wallet/deposits` — creates a pending deposit request with `Idempotency-Key` and JSON `{ "amount_minor": 10000 }`. Amount is Rp10.000–Rp100.000.000. No funds are credited: payment-provider collection, callbacks and verification are not configured.
- `GET /api/payments/methods` — reports wallet availability and external provider readiness. External payment methods are inactive.

Wallet transfers are internal only; they do not withdraw or remit real funds. Deposit approval/crediting, external payment providers, merchant settlement, KYC/KYB, refunds and reconciliation remain disabled until implemented and reviewed.

## Not yet exposed

Order creation, wallet/deposit, supplier sync, payment callbacks, password reset, email verification, and delivery credentials are not enabled. Do not create production payment flows until supplier and payment provider authentication has been verified with official documentation and sandbox tests.

## Error handling

- `400` invalid input
- `401` missing/invalid session or credentials
- `403` disallowed origin or insufficient role
- `404` route/product not found
- `409` duplicate account
- `429` rate limit
- `500` internal error (sensitive exception details are not returned)
