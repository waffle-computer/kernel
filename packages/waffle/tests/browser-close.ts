import { within } from "../scripts/owned-command.js"

/** A hang limit, not a speed target: a close takes far less even on a loaded machine. */
const BROWSER_CLOSE_LIMIT_MS = 30_000

/**
 * Closes a page, a context whose browser stays in use, or a browser no lifecycle owns. Playwright
 * waits for these closes without a limit, and WebKit has left one pending for good. Past the limit
 * this throws, so the runner fails there and its teardown ends the browser.
 *
 * To end a browser that a `BrowserRunnerLifecycle` launched, call only its `closeBrowser`: that
 * closes the browser's contexts too, and kills a browser that does not answer.
 */
export async function closeWithinLimit(
  target: { close(): Promise<void> },
  limitMs = BROWSER_CLOSE_LIMIT_MS,
): Promise<void> {
  // Made here, so that its stack names the caller.
  const hung = new Error(`A page, context or browser did not close within ${limitMs} ms`)
  const closed = await within(
    target.close().then(() => true),
    limitMs,
  )
  if (!closed) throw hung
}
