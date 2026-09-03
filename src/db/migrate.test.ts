import { Pool } from 'pg';
import { findMissingTables, loadSchemaSql, REQUIRED_TABLES, runMigrations } from './migrate';

type QueryFn = jest.Mock;

function fakePool(query: QueryFn): Pool {
  return { query } as unknown as Pool;
}

/** Mimics the to_regclass probe in findMissingTables. */
function tablesPresent(names: readonly string[]) {
  return {
    rows: REQUIRED_TABLES.map((table) => ({
      table_name: table,
      present: names.includes(table),
    })),
  };
}

const silentLogger = { info: () => {}, warn: () => {}, error: () => {} };

describe('loadSchemaSql', () => {
  it('resolves db/schema.sql from the compiled and source locations', () => {
    expect(() => loadSchemaSql()).not.toThrow();
    expect(loadSchemaSql().length).toBeGreaterThan(0);
  });

  it('declares every table the application requires', () => {
    const sql = loadSchemaSql();

    for (const table of REQUIRED_TABLES) {
      expect(sql).toMatch(new RegExp(`CREATE TABLE IF NOT EXISTS ${table}\\b`, 'i'));
    }
  });
});

describe('findMissingTables', () => {
  it('returns nothing when every required table exists', async () => {
    const query = jest.fn().mockResolvedValue(tablesPresent(REQUIRED_TABLES));

    await expect(findMissingTables(fakePool(query))).resolves.toEqual([]);
  });

  it('reports the tables that are absent', async () => {
    const query = jest.fn().mockResolvedValue(tablesPresent(['audit_log']));

    const missing = await findMissingTables(fakePool(query));

    expect(missing).toContain('flags');
    expect(missing).toContain('segments');
    expect(missing).not.toContain('audit_log');
  });
});

describe('runMigrations', () => {
  it('applies the schema and verifies the tables landed', async () => {
    const query = jest
      .fn()
      .mockResolvedValueOnce({ rows: [] }) // schema.sql
      .mockResolvedValueOnce(tablesPresent(REQUIRED_TABLES)); // verification

    await expect(runMigrations(fakePool(query), { logger: silentLogger })).resolves.toBeUndefined();

    expect(query).toHaveBeenCalledTimes(2);
  });

  it('fails when the schema ran but a required table is still missing', async () => {
    const query = jest.fn().mockImplementation((sql: string) => {
      if (sql.includes('to_regclass')) return Promise.resolve(tablesPresent(['audit_log']));
      return Promise.resolve({ rows: [] });
    });

    await expect(
      runMigrations(fakePool(query), { attempts: 1, logger: silentLogger })
    ).rejects.toThrow('Failed to apply database schema after 1 attempts');
  });

  it('retries a database that is not accepting connections yet', async () => {
    let applied = false;

    const query = jest.fn().mockImplementation((sql: string) => {
      if (sql.includes('to_regclass')) {
        return Promise.resolve(tablesPresent(REQUIRED_TABLES));
      }
      if (!applied) {
        applied = true;
        return Promise.reject(new Error('ECONNREFUSED'));
      }
      return Promise.resolve({ rows: [] });
    });

    await expect(
      runMigrations(fakePool(query), { attempts: 3, delayMs: 1, logger: silentLogger })
    ).resolves.toBeUndefined();
  });
});
