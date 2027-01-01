/**
 * How long a runtime may wait for its disk at the end when a case is not about that limit. On a busy computer one call of a real disk has
 * taken longer than the 10 seconds that an app has without saying anything, and then the page rightly says that it could not confirm the
 * save. It is shorter than what a case has in all, so the runtime can still say what it waited for.
 */
export const PATIENT = { shutdownTimeoutMs: 30_000 } as const
