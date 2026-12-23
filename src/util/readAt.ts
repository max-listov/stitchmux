/**
 * The moment a written snapshot is judged at: after it was read, never before. A clock taken before
 * the read — a default parameter, or a caller's `now` from earlier in its pass — is older than a
 * snapshot its producer wrote in between, and the reader called that snapshot clock skew: a live
 * session answered "Native projection is clock-skew" on a loaded machine. A caller's later `now`
 * still wins.
 */
export function readAt(now: number | undefined): number {
  return Math.max(now ?? 0, Date.now());
}
