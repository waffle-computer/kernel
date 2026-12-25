/** Work that nobody waits for shouldn't take time from the first command of a page, for which a person does wait. */
import type { Page } from "../page.ts"

/** Whoever says nothing for so long is no command that somebody looks at. */
const SILENCE_MS = 2000
/** What a program has said still has a way to go to the screen. A short command also ends in this time. */
const REST_MS = 100

/** Resolves a moment after the page's first command has said something or has ended, and at once when the page has started none. */
export async function afterFirstCommand({
  started,
  use,
  ending,
}: Pick<Page, "started" | "use" | "ending">): Promise<void> {
  const all = await started.catch(() => undefined)
  if (!all || !use.hasBegun || ending.hasBegun) return
  await atMost(SILENCE_MS, all.process.spoken, ending.signal)
  await atMost(REST_MS, new Promise(() => {}), ending.signal)
}
/** Waits for `what`, but no longer than this, and not beyond the end of the runtime. */
async function atMost(limitMs: number, what: Promise<void>, end: AbortSignal): Promise<void> {
  if (end.aborted) return
  const { promise, resolve } = Promise.withResolvers<void>()
  const stop = (): void => resolve()
  const timer = setTimeout(stop, limitMs)
  end.addEventListener("abort", stop, { once: true })
  await Promise.race([what, promise])
  clearTimeout(timer)
  end.removeEventListener("abort", stop)
}
