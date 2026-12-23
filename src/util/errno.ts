/** The system's or SQLite's code of a thrown value: `ENOENT`, `SQLITE_BUSY`; undefined without one. */
export function errnoCode(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined;
}
