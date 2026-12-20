/**
 * A small in-memory D1-compatible database backed by Node's built-in `node:sqlite`.
 * Implements the exact D1Database/D1PreparedStatement surface BAGUETTE uses, so the
 * same repositories, engine and Telegram handlers run unmodified in tests.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type { D1Database, D1Meta, D1PreparedStatement, D1Result } from '../../src/env.js';

type Bound = {
  sql: string;
  params: unknown[];
};

function normalizeParam(value: unknown): SQLInputValue {
  if (value === undefined || value === null) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Uint8Array) return value;
  if (typeof value === 'number' || typeof value === 'string' || typeof value === 'bigint') return value;
  return String(value);
}

function plainRow(row: unknown): Record<string, unknown> {
  return row && typeof row === 'object' ? { ...(row as Record<string, unknown>) } : {};
}

export class SqliteD1Database implements D1Database {
  readonly raw: DatabaseSync;

  constructor(path = ':memory:') {
    this.raw = new DatabaseSync(path);
  }

  /** Applies a migration .sql file (supports multiple statements). */
  applyFile(relativeToProject: string): void {
    const here = dirname(fileURLToPath(import.meta.url));
    const sql = readFileSync(resolve(here, '..', '..', relativeToProject), 'utf8');
    this.raw.exec(sql);
  }

  prepare(query: string): D1PreparedStatement {
    return new SqliteD1Statement(this.raw, { sql: query, params: [] });
  }

  async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
    const list = statements as SqliteD1Statement[];
    this.raw.exec('BEGIN');
    try {
      const results: D1Result<T>[] = [];
      for (const stmt of list) results.push(stmt.executeSync<T>());
      this.raw.exec('COMMIT');
      return results;
    } catch (error) {
      try {
        this.raw.exec('ROLLBACK');
      } catch {
        /* ignore */
      }
      throw error;
    }
  }

  async exec(query: string): Promise<{ count: number; duration: number }> {
    const start = Date.now();
    this.raw.exec(query);
    return { count: 1, duration: Date.now() - start };
  }

  close(): void {
    this.raw.close();
  }
}

class SqliteD1Statement implements D1PreparedStatement {
  constructor(
    private readonly db: DatabaseSync,
    private readonly bound: Bound,
  ) {}

  bind(...values: unknown[]): D1PreparedStatement {
    return new SqliteD1Statement(this.db, { sql: this.bound.sql, params: values });
  }

  private runStatement(): { rows: Record<string, unknown>[]; meta: D1Meta } {
    const stmt = this.db.prepare(this.bound.sql);
    const params = this.bound.params.map(normalizeParam);
    // StatementSync#all works for SELECT, INSERT..RETURNING and plain writes alike.
    const rows = stmt.all(...params).map(plainRow);
    const info = this.db.prepare('SELECT changes() AS c, last_insert_rowid() AS l').get() as
      | { c?: number | bigint; l?: number | bigint }
      | undefined;
    const isSelect = /^\s*(select|with|pragma)\b/i.test(this.bound.sql);
    const meta: D1Meta = {
      changes: typeof info?.c === 'bigint' ? Number(info.c) : (info?.c ?? 0),
      last_row_id: typeof info?.l === 'bigint' ? Number(info.l) : (info?.l ?? 0),
      duration: 0,
      rows_read: isSelect ? rows.length : 0,
      rows_written: isSelect ? 0 : Number(info?.c ?? 0),
    };
    return { rows, meta };
  }

  executeSync<T = unknown>(): D1Result<T> {
    const { rows, meta } = this.runStatement();
    return { results: rows as T[], success: true, meta };
  }

  async first<T = unknown>(colName?: string): Promise<T | null> {
    const { rows } = this.runStatement();
    const row = rows[0];
    if (!row) return null;
    if (colName) return (row[colName] ?? null) as T | null;
    return row as T;
  }

  async all<T = unknown>(): Promise<D1Result<T>> {
    const { rows, meta } = this.runStatement();
    return { results: rows as T[], success: true, meta };
  }

  async run(): Promise<D1Result> {
    const { rows, meta } = this.runStatement();
    return { results: rows, success: true, meta };
  }
}

/** Creates an in-memory database with every migration applied in filename order. */
export function createTestDb(): SqliteD1Database {
  const db = new SqliteD1Database();
  const dir = resolve(dirname(fileURLToPath(import.meta.url)), '../../migrations');
  const files = readdirSync(dir)
    .filter((name) => name.endsWith('.sql'))
    .sort();
  for (const name of files) db.applyFile(`migrations/${name}`);
  return db;
}
