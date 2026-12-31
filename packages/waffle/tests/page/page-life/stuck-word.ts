/** What the page asks of `stuck-worker.ts`, and what that says once it has what it was told to take. */
export const STUCK = { Lock: "stuck with the lock", File: "stuck with a mapped file" } as const
export type Stuck = (typeof STUCK)[keyof typeof STUCK]
