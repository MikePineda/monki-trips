/** `fetch` as the hand-written clients use it (uploads, event streams), so specs can pass their own. */
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>
