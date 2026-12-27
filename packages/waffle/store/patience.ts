/** Asking the browser for its storage again, while that is only gone for a moment. */

const FIRST_PAUSE_MS = 5
const MOST_PAUSE_MS = 500
export const LIMIT_MS = 5000

export interface Patience {
  /** The last error comes out after about this long. */
  readonly limitMs?: number
  /** An error that is an answer, so that asking again makes no sense. */
  readonly isAnswer?: (error: unknown) => boolean
}

/**
 * While the site's data is being cleared, or WebKit's storage process starts again, everything about storage can fail. So do
 * it again, with pauses that grow.
 */
export async function patiently<T>(
  work: () => Promise<T>,
  { limitMs = LIMIT_MS, isAnswer = () => false }: Patience = {},
): Promise<T> {
  const end = performance.now() + limitMs
  for (let pause = FIRST_PAUSE_MS; ; pause = Math.min(2 * pause, MOST_PAUSE_MS)) {
    try {
      return await work()
    } catch (error) {
      if (isAnswer(error) || performance.now() + pause > end) throw error
    }
    await new Promise((resolve) => setTimeout(resolve, pause))
  }
}
/** Nothing if it fails, or if the browser gives no answer at all. */
export async function within<T>(limitMs: number, work: Promise<T>): Promise<T | undefined> {
  const late = Promise.withResolvers<undefined>()
  const timer = setTimeout(late.resolve, limitMs)
  try {
    return await Promise.race([work, late.promise])
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
  }
}
