/** Work that nobody waits for shouldn't take time from the first command of a page, for which a person does wait. */
import type { Page } from "../page.ts"

/** Whoever says nothing for so long is no command that somebody looks at. */
const SILENCE_MS = 2000

/**
 * Resolves once what the page's first command has said is on the screen, or when it has ended, and at once when the page has
 * started none. The next task is not enough: in WebKit a large download keeps the page's thread until all of it is there, and
 * nothing is drawn until then.
 */
export async function afterFirstCommand(
  { started, use, ending }: Pick<Page, "started" | "use" | "ending">,
  draw = drawn,
): Promise<void> {
  const all = await started.catch(() => undefined)
  if (!all || !use.hasBegun || ending.hasBegun) return
  await atMost(SILENCE_MS, all.process.spoken, ending.signal)
  await atMost(SILENCE_MS, draw(), ending.signal)
}
/** Resolves when the browser has drawn what the page shows now. A hidden page is not drawn, and a Worker has no screen. */
function drawn(): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>()
  // The drawing comes between the frame's own work and the next task.
  const next = (): void => void setTimeout(resolve, 0)
  if (globalThis.document?.visibilityState === "visible") requestAnimationFrame(next)
  else next()
  return promise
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
