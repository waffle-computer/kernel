/** Work that nobody waits for shouldn't take time from the first command of a page, for which a person does wait. */
import type { Page } from "../page.ts"

/** Whoever says nothing for so long is no command that somebody looks at. */
const SILENCE_MS = 2000

/** Resolves when the page's first command has said something or has ended, and at once when the page has started none. */
export async function afterFirstCommand({
  started,
  use,
  ending,
}: Pick<Page, "started" | "use" | "ending">): Promise<void> {
  const all = await started.catch(() => undefined)
  if (!all || !use.hasBegun || ending.hasBegun) return
  const { promise, resolve } = Promise.withResolvers<void>()
  const timer = setTimeout(resolve, SILENCE_MS)
  ending.signal.addEventListener("abort", () => resolve(), { once: true })
  await Promise.race([all.process.spoken, promise])
  clearTimeout(timer)
}
