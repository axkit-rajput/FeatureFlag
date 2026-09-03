import { Pool } from 'pg';
import { CreateSegmentInput, Segment, SegmentCondition } from '../types';
import {
  ConflictError,
  NotFoundError,
  PG_INVALID_TEXT_REPRESENTATION,
  PG_UNIQUE_VIOLATION,
  pgErrorCode,
} from '../errors';

interface SegmentRow {
  id: string;
  name: string;
  conditions: SegmentCondition[];
  created_at: Date;
  updated_at: Date;
}

function rowToSegment(row: SegmentRow): Segment {
  return {
    id: row.id,
    name: row.name,
    conditions: row.conditions,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

export class SegmentStore {
  constructor(private pool: Pool) {}

  async create(input: CreateSegmentInput): Promise<Segment> {
    try {
      const result = await this.pool.query<SegmentRow>(
        `INSERT INTO segments (name, conditions) VALUES ($1, $2) RETURNING *`,
        [input.name, JSON.stringify(input.conditions)]
      );
      return rowToSegment(result.rows[0]);
    } catch (err) {
      if (pgErrorCode(err) === PG_UNIQUE_VIOLATION) {
        throw new ConflictError(`Segment with name "${input.name}" already exists`, { cause: err });
      }
      throw err;
    }
  }

  async getByName(name: string): Promise<Segment | undefined> {
    const result = await this.pool.query<SegmentRow>('SELECT * FROM segments WHERE name = $1', [
      name,
    ]);
    return result.rows[0] ? rowToSegment(result.rows[0]) : undefined;
  }

  async getAll(): Promise<Segment[]> {
    const result = await this.pool.query<SegmentRow>('SELECT * FROM segments ORDER BY created_at');
    return result.rows.map(rowToSegment);
  }

  async delete(id: string): Promise<boolean> {
    try {
      const result = await this.pool.query('DELETE FROM segments WHERE id = $1', [id]);
      return (result.rowCount ?? 0) > 0;
    } catch (err) {
      if (pgErrorCode(err) === PG_INVALID_TEXT_REPRESENTATION) {
        return false;
      }
      throw err;
    }
  }

  async update(
    id: string,
    changes: Partial<Pick<Segment, 'name'> & { conditions: SegmentCondition[] }>
  ): Promise<Segment> {
    const existing = await this.findRowById(id);
    if (!existing) {
      throw new NotFoundError(`Segment with id "${id}" not found`);
    }

    const current = rowToSegment(existing);
    const newName = changes.name ?? current.name;
    const newConditions = changes.conditions ?? current.conditions;

    try {
      const result = await this.pool.query<SegmentRow>(
        `UPDATE segments SET name = $1, conditions = $2, updated_at = now() WHERE id = $3 RETURNING *`,
        [newName, JSON.stringify(newConditions), id]
      );
      return rowToSegment(result.rows[0]);
    } catch (err) {
      if (pgErrorCode(err) === PG_UNIQUE_VIOLATION) {
        throw new ConflictError(`Segment with name "${newName}" already exists`, { cause: err });
      }
      throw err;
    }
  }

  private async findRowById(id: string): Promise<SegmentRow | undefined> {
    try {
      const result = await this.pool.query<SegmentRow>('SELECT * FROM segments WHERE id = $1', [
        id,
      ]);
      return result.rows[0];
    } catch (err) {
      if (pgErrorCode(err) === PG_INVALID_TEXT_REPRESENTATION) {
        return undefined;
      }
      throw err;
    }
  }
}
