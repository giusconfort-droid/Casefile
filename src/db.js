const { DatabaseSync } = require('node:sqlite');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS firms (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  plan TEXT NOT NULL DEFAULT 'solo',
  stripe_customer_id TEXT,
  stripe_subscription_id TEXT,
  subscription_status TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  firm_id INTEGER NOT NULL REFERENCES firms(id),
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'member',
  active INTEGER NOT NULL DEFAULT 1,
  password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS sessions (
  id_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  csrf TEXT NOT NULL,
  flash TEXT,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS clients (
  id INTEGER PRIMARY KEY,
  firm_id INTEGER NOT NULL REFERENCES firms(id),
  name TEXT NOT NULL,
  email TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS matters (
  id INTEGER PRIMARY KEY,
  firm_id INTEGER NOT NULL REFERENCES firms(id),
  client_id INTEGER NOT NULL REFERENCES clients(id),
  number TEXT NOT NULL,
  title TEXT NOT NULL,
  practice_area TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open',
  opposing_party TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  hourly_rate INTEGER NOT NULL DEFAULT 0,
  opened_on TEXT NOT NULL,
  closed_on TEXT,
  UNIQUE (firm_id, number)
);
CREATE TABLE IF NOT EXISTS deadlines (
  id INTEGER PRIMARY KEY,
  firm_id INTEGER NOT NULL REFERENCES firms(id),
  matter_id INTEGER NOT NULL REFERENCES matters(id),
  title TEXT NOT NULL,
  due_on TEXT NOT NULL,
  assigned_to INTEGER REFERENCES users(id),
  done INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS time_entries (
  id INTEGER PRIMARY KEY,
  firm_id INTEGER NOT NULL REFERENCES firms(id),
  matter_id INTEGER NOT NULL REFERENCES matters(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  worked_on TEXT NOT NULL,
  minutes INTEGER NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  billable INTEGER NOT NULL DEFAULT 1,
  rate INTEGER NOT NULL DEFAULT 0,
  billed INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS notes (
  id INTEGER PRIMARY KEY,
  firm_id INTEGER NOT NULL REFERENCES firms(id),
  matter_id INTEGER NOT NULL REFERENCES matters(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  body TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
-- Who accepted which version of the legal documents, and when.
CREATE TABLE IF NOT EXISTS legal_acceptances (
  id INTEGER PRIMARY KEY,
  firm_id INTEGER NOT NULL REFERENCES firms(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  version TEXT NOT NULL,
  accepted_at TEXT NOT NULL DEFAULT (datetime('now'))
);
-- Erased firms: only their number, so it is never given to someone else.
CREATE TABLE IF NOT EXISTS deleted_firms (
  id INTEGER PRIMARY KEY,
  deleted_at TEXT NOT NULL DEFAULT (datetime('now'))
);
-- Stripe Connect: one connected account per firm, plus its platform subscription.
CREATE TABLE IF NOT EXISTS connect_accounts (
  firm_id INTEGER PRIMARY KEY REFERENCES firms(id),
  account_id TEXT NOT NULL UNIQUE,
  subscription_id TEXT,
  subscription_status TEXT,
  subscription_price_id TEXT,
  subscription_quantity INTEGER,
  subscription_ends_at TEXT,
  subscription_paused INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_clients_firm ON clients(firm_id);
CREATE INDEX IF NOT EXISTS idx_matters_firm ON matters(firm_id, status);
CREATE INDEX IF NOT EXISTS idx_deadlines_firm ON deadlines(firm_id, done, due_on);
CREATE INDEX IF NOT EXISTS idx_time_firm ON time_entries(firm_id, matter_id);
CREATE INDEX IF NOT EXISTS idx_notes_matter ON notes(matter_id);
`;

function openDb(path) {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA secure_delete = ON;'); // overwrite erased records instead of leaving them in free pages
  if (path !== ':memory:') db.exec('PRAGMA journal_mode = WAL;');
  db.exec(SCHEMA);
  // Databases created before billing existed lack these columns.
  const firmCols = db.prepare('PRAGMA table_info(firms)').all().map((c) => c.name);
  for (const col of ['stripe_customer_id', 'stripe_subscription_id', 'subscription_status']) {
    if (!firmCols.includes(col)) db.exec(`ALTER TABLE firms ADD COLUMN ${col} TEXT`);
  }
  return {
    raw: db,
    all: (sql, ...p) => db.prepare(sql).all(...p),
    get: (sql, ...p) => db.prepare(sql).get(...p),
    run: (sql, ...p) => db.prepare(sql).run(...p),
    tx(fn) {
      db.exec('BEGIN');
      try {
        const out = fn();
        db.exec('COMMIT');
        return out;
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
  };
}

module.exports = { openDb };
