/**
 * Domain errors that carry an intended HTTP status.
 *
 * The route handlers used to map *every* thrown error to a single status code,
 * which made real failures (missing tables, dead connections) look like
 * ordinary user conflicts. Repositories now signal intent explicitly.
 */

/** Postgres SQLSTATE codes the repositories care about. */
export const PG_UNIQUE_VIOLATION = '23505';
export const PG_INVALID_TEXT_REPRESENTATION = '22P02';
export const PG_UNDEFINED_TABLE = '42P01';

/** The request conflicts with existing state — maps to HTTP 409. */
export class ConflictError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'ConflictError';
  }
}

/** The requested entity does not exist — maps to HTTP 404. */
export class NotFoundError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'NotFoundError';
  }
}

export function pgErrorCode(err: unknown): string | undefined {
  return (err as { code?: string } | null | undefined)?.code;
}
