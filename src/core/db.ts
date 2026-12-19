import type { D1Database, D1PreparedStatement, D1Result } from '../env.js';
import type { Budget } from './budget.js';

export type SqlValue = string | number | null;

/**
 * Thin wrapper around the D1 binding that routes every call through the
 * invocation Budget. Use `stmt()` + `batch()` when several statements can be
 * grouped: D1 counts a whole batch() as ONE query against the 50-subrequest
 * limit, while each individual .first()/.all()/.run() counts as one.
 */
export class Db {
  queries = 0;

  constructor(
    private readonly d1: D1Database,
    private readonly budget: Budget | null = null,
  ) {}

  stmt(sql: string, ...params: SqlValue[]): D1PreparedStatement {
    const prepared = this.d1.prepare(sql);
    return params.length ? prepared.bind(...params) : prepared;
  }

  private charge(kind: string): void {
    this.queries += 1;
    this.budget?.spend(1, kind);
  }

  async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
    if (!statements.length) return [];
    this.charge('d1.batch');
    return this.d1.batch<T>(statements);
  }

  async all<T = unknown>(sql: string, ...params: SqlValue[]): Promise<T[]> {
    this.charge('d1.all');
    const result = await this.stmt(sql, ...params).all<T>();
    return result.results ?? [];
  }

  async first<T = unknown>(sql: string, ...params: SqlValue[]): Promise<T | null> {
    this.charge('d1.first');
    const row = await this.stmt(sql, ...params).first<T>();
    return (row ?? null) as T | null;
  }

  async run(sql: string, ...params: SqlValue[]): Promise<D1Result> {
    this.charge('d1.run');
    return this.stmt(sql, ...params).run();
  }
}

export function changesOf(result: D1Result | undefined | null): number {
  return result?.meta?.changes ?? 0;
}

export function nowIso(): string {
  return new Date().toISOString();
}

/** Short, URL/callback-safe identifier. */
export function newId(prefix: string, size = 8): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = new Uint8Array(size);
  crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < size; i++) out += alphabet[bytes[i]! % alphabet.length];
  return `${prefix}_${out}`;
}

/** Escapes a string for use inside JSON stored in SQLite json_extract paths etc. Not SQL injection relevant (always bind). */
export function parseJson<T>(text: string | null | undefined, fallback: T): T {
  if (!text) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}
