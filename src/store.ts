// SQLite (built into Node) for quota snapshots and the overflow spend ledger.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { accountOf, MAIN, type Snapshot, type Vendor } from './pace.ts';

export class Store {
  db: DatabaseSync;
  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS snapshots (
        id INTEGER PRIMARY KEY, vendor TEXT NOT NULL, window TEXT NOT NULL, used_pct REAL NOT NULL,
        resets_at INTEGER, duration_mins INTEGER, observed_at INTEGER NOT NULL, source TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS snap_vw ON snapshots(vendor, window, observed_at);
      CREATE TABLE IF NOT EXISTS spend (
        id INTEGER PRIMARY KEY, at INTEGER NOT NULL, vendor TEXT NOT NULL, usd REAL NOT NULL, note TEXT);
      CREATE TABLE IF NOT EXISTS raw (
        source TEXT PRIMARY KEY, at INTEGER NOT NULL, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
    // Readings are kept per account (a vendor may have several logins); older rows are the main one's.
    if (!(this.db.prepare('PRAGMA table_info(snapshots)').all() as any[]).some((c) => c.name === 'account')) {
      this.db.exec(`ALTER TABLE snapshots ADD COLUMN account TEXT NOT NULL DEFAULT '${MAIN}'`);
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS snap_vaw ON snapshots(vendor, account, window, observed_at)');
  }

  /** A setting made in the apps or the dashboard, as JSON; null when it was never set. */
  setting<T>(key: string): T | null {
    const r = this.db.prepare('SELECT value FROM settings WHERE key=?').get(key) as any;
    try { return r ? JSON.parse(r.value) : null; } catch { return null; }
  }
  setSetting(key: string, value: unknown) {
    this.db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, JSON.stringify(value));
  }

  addSnapshot(s: Snapshot) {
    const a = accountOf(s);
    // Skip exact repeats so frequent status-line posts don't bloat the table.
    const last = this.db.prepare(
      'SELECT id, used_pct, resets_at FROM snapshots WHERE vendor=? AND account=? AND window=? ORDER BY observed_at DESC, id DESC LIMIT 1',
    ).get(s.vendor, a, s.window) as any;
    if (last && last.used_pct === s.usedPct && last.resets_at === s.resetsAt) {
      this.db.prepare('UPDATE snapshots SET observed_at=?, source=? WHERE id=?').run(s.observedAt, s.source, last.id);
      return;
    }
    this.db.prepare(
      'INSERT INTO snapshots (vendor, account, window, used_pct, resets_at, duration_mins, observed_at, source) VALUES (?,?,?,?,?,?,?,?)',
    ).run(s.vendor, a, s.window, s.usedPct, s.resetsAt, s.durationMins, s.observedAt, s.source);
  }

  /** The newest reading of every window of every account. */
  latest(): Snapshot[] {
    const rows = this.db.prepare(`
      SELECT * FROM snapshots WHERE id IN (
        SELECT id FROM (SELECT id, ROW_NUMBER() OVER (PARTITION BY vendor, account, window ORDER BY observed_at DESC, id DESC) n FROM snapshots) WHERE n = 1)`).all() as any[];
    return rows.map((r) => ({
      vendor: r.vendor as Vendor, window: r.window, usedPct: r.used_pct, resetsAt: r.resets_at,
      durationMins: r.duration_mins, observedAt: r.observed_at, source: r.source, account: r.account,
    }));
  }

  history(vendor: string, window: string, since: number, account = MAIN) {
    return this.db.prepare(
      'SELECT used_pct, resets_at, observed_at FROM snapshots WHERE vendor=? AND account=? AND window=? AND observed_at>=? ORDER BY observed_at',
    ).all(vendor, account, window, since);
  }

  setRaw(source: string, body: string, at: number) {
    this.db.prepare('INSERT INTO raw (source, at, body) VALUES (?,?,?) ON CONFLICT(source) DO UPDATE SET at=excluded.at, body=excluded.body')
      .run(source, at, body);
  }

  getRaw(source: string) {
    return this.db.prepare('SELECT at, body FROM raw WHERE source=?').get(source) as { at: number; body: string } | undefined;
  }

  // only: one vendor's spend. except: everything but these (the overflow budget ignores the extra models' own caps).
  spentThisMonth(now: number, only?: string, except: string[] = []): number {
    const d = new Date(now * 1000);
    const start = Math.floor(new Date(d.getFullYear(), d.getMonth(), 1).getTime() / 1000);
    const rows = this.db.prepare('SELECT vendor, COALESCE(SUM(usd),0) t FROM spend WHERE at>=? GROUP BY vendor').all(start) as any[];
    const r = { t: rows.filter((x) => (only ? x.vendor === only : !except.includes(x.vendor))).reduce((a, x) => a + x.t, 0) };
    return r.t;
  }
}
