'use strict';

const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const DB_DIR = path.join(__dirname, '..', '.data');
fs.mkdirSync(DB_DIR, { recursive: true });

const db = new DatabaseSync(path.join(DB_DIR, 'app.db'));
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id          TEXT PRIMARY KEY,
  email       TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  nickname    TEXT NOT NULL,
  credits     INTEGER NOT NULL DEFAULT 0,
  role        TEXT NOT NULL DEFAULT 'user',
  created_at  TEXT NOT NULL,
  last_login_at TEXT
);

CREATE TABLE IF NOT EXISTS sessions (
  token      TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS orders (
  out_trade_no TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users(id),
  credits      INTEGER NOT NULL,
  amount_fen   INTEGER NOT NULL,
  status       TEXT NOT NULL DEFAULT 'CREATED',
  transaction_id TEXT,
  code_url     TEXT,
  created_at   TEXT NOT NULL,
  paid_at      TEXT
);
CREATE INDEX IF NOT EXISTS idx_orders_user ON orders(user_id);

CREATE TABLE IF NOT EXISTS credit_ledger (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    TEXT NOT NULL REFERENCES users(id),
  delta      INTEGER NOT NULL,
  reason     TEXT NOT NULL,
  ref        TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ledger_user ON credit_ledger(user_id);

CREATE TABLE IF NOT EXISTS runs (
  id         TEXT PRIMARY KEY,
  user_id    TEXT,
  status     TEXT NOT NULL,
  stage      TEXT,
  mode       TEXT,
  title      TEXT,
  error      TEXT,
  result_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_runs_user ON runs(user_id);
`);

// 轻量迁移：为订单表补上人工充值审核所需字段。
const orderColumns = db.prepare('PRAGMA table_info(orders)').all().map((c) => c.name);
for (const [column, ddl] of [
  ['proof_path', 'TEXT'],
  ['note', 'TEXT'],
  ['reviewed_by', 'TEXT'],
]) {
  if (!orderColumns.includes(column)) db.exec(`ALTER TABLE orders ADD COLUMN ${column} ${ddl}`);
}

function now() { return new Date().toISOString(); }

module.exports = { db, now };
