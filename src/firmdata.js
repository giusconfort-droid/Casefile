// Everything a firm owns in the database: exporting it and erasing it.

// Children before parents, so foreign keys hold while deleting. `sessions` is
// the only table without firm_id; test/data.test.js fails if a new one is missing here.
const FIRM_TABLES = [
  'notes', 'time_entries', 'deadlines', 'matters', 'clients', 'connect_accounts', 'legal_acceptances', 'users',
];

const STATUS = { open: 'aperta', pending: 'in attesa', closed: 'chiusa' };
const yes = (v) => (v ? 'sì' : 'no');
const dec = (n) => n.toFixed(2).replace('.', ',');

// One spreadsheet per kind of record. Every query takes the firm ID once.
const SHEETS = {
  clienti: {
    label: 'Clienti',
    sql: 'SELECT * FROM clients WHERE firm_id = ? ORDER BY id',
    columns: [['Nome', (c) => c.name], ['Email', (c) => c.email], ['Telefono', (c) => c.phone], ['Note', (c) => c.notes], ['Creato il', (c) => c.created_at]],
  },
  pratiche: {
    label: 'Pratiche',
    sql: 'SELECT m.*, c.name AS client_name FROM matters m JOIN clients c ON c.id = m.client_id WHERE m.firm_id = ? ORDER BY m.id',
    columns: [['Numero', (m) => m.number], ['Titolo', (m) => m.title], ['Cliente', (m) => m.client_name], ['Controparte', (m) => m.opposing_party],
      ['Materia', (m) => m.practice_area], ['Stato', (m) => STATUS[m.status] || m.status], ['Descrizione', (m) => m.description],
      ['Tariffa oraria', (m) => dec(m.hourly_rate / 100)], ['Aperta il', (m) => m.opened_on], ['Chiusa il', (m) => m.closed_on]],
  },
  scadenze: {
    label: 'Scadenze',
    sql: `SELECT d.*, m.number, u.name AS assignee FROM deadlines d JOIN matters m ON m.id = d.matter_id
            LEFT JOIN users u ON u.id = d.assigned_to WHERE d.firm_id = ? ORDER BY d.due_on, d.id`,
    columns: [['Data', (d) => d.due_on], ['Scadenza', (d) => d.title], ['Pratica', (d) => d.number], ['Assegnata a', (d) => d.assignee], ['Fatta', (d) => yes(d.done)]],
  },
  ore: {
    label: 'Ore',
    sql: `SELECT t.*, m.number, u.name AS user_name FROM time_entries t JOIN matters m ON m.id = t.matter_id
            JOIN users u ON u.id = t.user_id WHERE t.firm_id = ? ORDER BY t.worked_on, t.id`,
    columns: [['Data', (t) => t.worked_on], ['Pratica', (t) => t.number], ['Professionista', (t) => t.user_name], ['Attività', (t) => t.description],
      ['Ore', (t) => dec(t.minutes / 60)], ['Tariffa oraria', (t) => dec(t.rate / 100)], ['Fatturabile', (t) => yes(t.billable)], ['Fatturata', (t) => yes(t.billed)]],
  },
  note: {
    label: 'Note',
    sql: `SELECT n.*, m.number, u.name AS user_name FROM notes n JOIN matters m ON m.id = n.matter_id
            JOIN users u ON u.id = n.user_id WHERE n.firm_id = ? ORDER BY n.id`,
    columns: [['Data', (n) => n.created_at], ['Pratica', (n) => n.number], ['Autore', (n) => n.user_name], ['Nota', (n) => n.body]],
  },
};

function sheetRows(db, name, firmId) {
  const { sql, columns } = SHEETS[name];
  return [columns.map(([title]) => title), ...db.all(sql, firmId).map((row) => columns.map(([, value]) => value(row)))];
}

// The complete copy, for moving to another program. Password hashes stay out.
function exportFirm(db, firmId) {
  const out = { exported_at: new Date().toISOString(), firm: db.get('SELECT * FROM firms WHERE id = ?', firmId) };
  for (const table of [...FIRM_TABLES].reverse()) out[table] = db.all(`SELECT * FROM ${table} WHERE firm_id = ?`, firmId);
  for (const user of out.users) delete user.password_hash;
  return out;
}

// Firm IDs are never reused: Stripe events name the firm by ID, and a late one
// about an erased firm must not reach the next firm that signs up.
function createFirm(db, name) {
  const { id } = db.get(`SELECT MAX(COALESCE((SELECT MAX(id) FROM firms), 0),
                                    COALESCE((SELECT MAX(id) FROM deleted_firms), 0)) + 1 AS id`);
  db.run('INSERT INTO firms (id, name) VALUES (?, ?)', id, name);
  return id;
}

function deleteFirm(db, firmId) {
  db.tx(() => {
    db.run('DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE firm_id = ?)', firmId);
    for (const table of FIRM_TABLES) db.run(`DELETE FROM ${table} WHERE firm_id = ?`, firmId);
    db.run('DELETE FROM firms WHERE id = ?', firmId);
    db.run('INSERT INTO deleted_firms (id) VALUES (?)', firmId); // the number only, nothing personal
  });
  // The write-ahead log still holds the old pages: fold it in and empty it.
  db.raw.exec('PRAGMA wal_checkpoint(TRUNCATE)');
}

function deleteMatter(db, firmId, matterId) {
  db.tx(() => {
    for (const table of ['notes', 'time_entries', 'deadlines']) {
      db.run(`DELETE FROM ${table} WHERE firm_id = ? AND matter_id = ?`, firmId, matterId);
    }
    db.run('DELETE FROM matters WHERE firm_id = ? AND id = ?', firmId, matterId);
  });
}

module.exports = { FIRM_TABLES, SHEETS, sheetRows, exportFirm, createFirm, deleteFirm, deleteMatter };
