// Thin wrapper around Node's built-in SQLite (node:sqlite, Node >= 22.13) that adds the two
// better-sqlite3 helpers this app uses: db.pragma() and db.transaction().
// Built-in SQLite needs no native addon, so it runs on hosts with an old glibc
// (e.g. cPanel/CloudLinux), where better-sqlite3's prebuilt binary fails with
// "GLIBC_2.29 not found".
const { DatabaseSync } = require('node:sqlite');

class Database extends DatabaseSync {
  constructor(file) {
    super(file);
    this._depth = 0;
  }

  pragma(statement) {
    return this.prepare(`PRAGMA ${statement}`).all();
  }

  // Same contract as better-sqlite3: returns a function that runs fn inside a transaction,
  // commits on return, rolls back on throw. Nested calls use savepoints.
  transaction(fn) {
    const db = this;
    return function (...args) {
      const sp = `sp_${db._depth}`;
      const outer = db._depth === 0;
      db.exec(outer ? 'BEGIN' : `SAVEPOINT ${sp}`);
      db._depth++;
      try {
        const result = fn.apply(this, args);
        db._depth--;
        db.exec(outer ? 'COMMIT' : `RELEASE ${sp}`);
        return result;
      } catch (err) {
        db._depth--;
        if (outer) { try { db.exec('ROLLBACK'); } catch {} }
        else db.exec(`ROLLBACK TO ${sp}; RELEASE ${sp}`);
        throw err;
      }
    };
  }
}

module.exports = Database;
