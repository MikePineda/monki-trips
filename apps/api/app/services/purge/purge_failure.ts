/**
 * What a purge log may say about an error: its code or class. Messages and
 * details of the database and the storage carry ids and keys, so they never
 * reach the log.
 */
export function purgeFailure(error: unknown): string {
  if (!(error instanceof Error)) return 'unknown'
  const { code } = error as { code?: unknown }
  return typeof code === 'string' ? code : error.name
}
