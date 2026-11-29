PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS baypay_wallet_accounts (
  id TEXT PRIMARY KEY,
  user_id TEXT UNIQUE REFERENCES users(id) ON DELETE RESTRICT,
  account_type TEXT NOT NULL CHECK (account_type IN ('user_wallet','system_clearing')),
  balance_minor INTEGER NOT NULL DEFAULT 0,
  currency TEXT NOT NULL DEFAULT 'IDR' CHECK (currency = 'IDR'),
  allow_negative INTEGER NOT NULL DEFAULT 0 CHECK (allow_negative IN (0,1)),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  CHECK (allow_negative = 1 OR balance_minor >= 0),
  CHECK (
    (account_type = 'user_wallet' AND user_id IS NOT NULL AND allow_negative = 0)
    OR (account_type = 'system_clearing' AND user_id IS NULL AND allow_negative = 1)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS baypay_wallet_system_clearing_idx
  ON baypay_wallet_accounts(account_type)
  WHERE account_type = 'system_clearing';

CREATE TABLE IF NOT EXISTS baypay_ledger_transactions (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  transaction_type TEXT NOT NULL CHECK (transaction_type IN ('deposit','transfer','payment','refund','fee')),
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  counterparty_user_id TEXT REFERENCES users(id) ON DELETE RESTRICT,
  amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
  currency TEXT NOT NULL DEFAULT 'IDR' CHECK (currency = 'IDR'),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','completed','failed')),
  description TEXT,
  reference_type TEXT,
  reference_id TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS baypay_ledger_user_created_idx
  ON baypay_ledger_transactions(user_id, created_at);

CREATE TABLE IF NOT EXISTS baypay_ledger_entries (
  id TEXT PRIMARY KEY,
  transaction_id TEXT NOT NULL REFERENCES baypay_ledger_transactions(id) ON DELETE RESTRICT,
  account_id TEXT NOT NULL REFERENCES baypay_wallet_accounts(id) ON DELETE RESTRICT,
  amount_minor INTEGER NOT NULL CHECK (amount_minor <> 0),
  balance_before_minor INTEGER NOT NULL,
  balance_after_minor INTEGER NOT NULL,
  description TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(transaction_id, account_id),
  CHECK (balance_after_minor = balance_before_minor + amount_minor)
);

CREATE INDEX IF NOT EXISTS baypay_ledger_entries_account_idx
  ON baypay_ledger_entries(account_id, created_at);

CREATE TRIGGER IF NOT EXISTS baypay_wallet_entry_validate
BEFORE INSERT ON baypay_ledger_entries
BEGIN
  SELECT CASE
    WHEN (SELECT status FROM baypay_ledger_transactions WHERE id = NEW.transaction_id) <> 'pending'
    THEN RAISE(ABORT, 'ledger transaction is not pending')
  END;
  SELECT CASE
    WHEN NOT EXISTS (
      SELECT 1 FROM baypay_wallet_accounts a
      JOIN baypay_ledger_transactions t ON t.id = NEW.transaction_id
      WHERE a.id = NEW.account_id
        AND a.is_active = 1
        AND a.currency = t.currency
        AND a.balance_minor = NEW.balance_before_minor
        AND (a.allow_negative = 1 OR a.balance_minor + NEW.amount_minor >= 0)
    )
    THEN RAISE(ABORT, 'wallet balance or account state is invalid')
  END;
END;

CREATE TRIGGER IF NOT EXISTS baypay_wallet_entry_apply
AFTER INSERT ON baypay_ledger_entries
BEGIN
  UPDATE baypay_wallet_accounts
  SET balance_minor = NEW.balance_after_minor,
      updated_at = datetime('now')
  WHERE id = NEW.account_id;
END;

CREATE TRIGGER IF NOT EXISTS baypay_wallet_entry_immutable_update
BEFORE UPDATE ON baypay_ledger_entries
BEGIN
  SELECT RAISE(ABORT, 'ledger entries are immutable');
END;

CREATE TRIGGER IF NOT EXISTS baypay_wallet_entry_immutable_delete
BEFORE DELETE ON baypay_ledger_entries
BEGIN
  SELECT RAISE(ABORT, 'ledger entries are immutable');
END;

CREATE TRIGGER IF NOT EXISTS baypay_ledger_transaction_complete
BEFORE UPDATE OF status ON baypay_ledger_transactions
WHEN NEW.status = 'completed' AND OLD.status = 'pending'
BEGIN
  SELECT CASE
    WHEN (SELECT COUNT(*) FROM baypay_ledger_entries WHERE transaction_id = NEW.id) < 2
      OR (SELECT COALESCE(SUM(amount_minor), 0) FROM baypay_ledger_entries WHERE transaction_id = NEW.id) <> 0
    THEN RAISE(ABORT, 'ledger transaction must have balanced entries')
  END;
END;

CREATE TRIGGER IF NOT EXISTS baypay_ledger_transaction_status_immutable
BEFORE UPDATE OF status ON baypay_ledger_transactions
WHEN OLD.status <> 'pending'
BEGIN
  SELECT RAISE(ABORT, 'ledger transaction status is final');
END;

INSERT OR IGNORE INTO baypay_wallet_accounts (
  id, user_id, account_type, balance_minor, currency, allow_negative
)
SELECT lower(hex(randomblob(16))), id, 'user_wallet', 0, 'IDR', 0
FROM users;

INSERT OR IGNORE INTO baypay_wallet_accounts (
  id, user_id, account_type, balance_minor, currency, allow_negative
)
VALUES ('baypay_system_clearing', NULL, 'system_clearing', 0, 'IDR', 1);

ALTER TABLE deposits ADD COLUMN idempotency_key TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS baypay_deposits_idempotency_idx
  ON deposits(user_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
