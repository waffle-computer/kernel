/** Wait between attempts on an OPFS file that another handle may still hold. */
const HANDOFF_RETRY_MS = 20

/** One attempt: its value, or the browser's error. */
export type HandoffAttempt<T> = { readonly value: T } | { readonly error: unknown }

/** How one handoff wait decides, after each failed attempt, whether to try again. */
export interface HandoffWait {
  /** The `performance.now()` time after which no attempt starts. */
  readonly deadline: number
  /** True once the wait must end early. */
  readonly aborted?: () => boolean
  /** Throw to end the wait with `error` or another error; return to try again. */
  readonly retry: (error: unknown) => void | Promise<void>
  /** The error to throw once the deadline passed or the wait was aborted. */
  readonly expired: (error: unknown) => unknown
  /**
   * Runs after each retry interval, before the next attempt; a throw ends the wait. In Chromium, a
   * create, a sync handle open or a removal through a handle from before Clear site data breaks the
   * site's OPFS until the browser restarts. So every wait checks here that its storage is still
   * there, or looks its handles up again from a fresh root. A clear that lands between this check
   * and the attempt can still break the site: no call checks and acts at once.
   */
  readonly beforeRetry: () => Promise<void>
}

/**
 * Run `attempt` until it succeeds, waiting out another handle on the same OPFS file. A browser
 * releases the handles of a stopped Worker on its own storage thread, so a handle can outlive the
 * proof that its Worker exited by a moment.
 */
export async function retryHandoff<T>(
  attempt: () => Promise<HandoffAttempt<T>>,
  wait: HandoffWait,
): Promise<T> {
  for (;;) {
    const outcome = await attempt()
    if ("value" in outcome) return outcome.value
    await wait.retry(outcome.error)
    if (!(await retryBefore(wait))) throw wait.expired(outcome.error)
    await wait.beforeRetry()
  }
}

/** Wait out one retry interval; false once the deadline has passed or the wait was aborted. */
async function retryBefore({ deadline, aborted }: HandoffWait): Promise<boolean> {
  const open = () => !aborted?.() && performance.now() < deadline
  if (open()) await new Promise((resolve) => setTimeout(resolve, HANDOFF_RETRY_MS))
  return open()
}
