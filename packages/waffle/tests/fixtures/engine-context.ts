import type { Browser, BrowserContext } from "playwright"
import type { BrowserRunnerLifecycle, engines } from "../../testing/browser-runner-lifecycle.js"

/**
 * Run `body` in a fresh context of `engine`, then close it. WebKit gets a persistent profile in
 * the runner's scratch, and Firefox on Linux keeps its temporary files under
 * `WAFFLE_BROWSER_SHM_ROOT` (default `/dev/shm`) while it runs. `label` names those directories.
 */
export async function withEngineContext(
  lifecycle: BrowserRunnerLifecycle,
  engine: keyof typeof engines,
  label: string,
  body: (context: BrowserContext, browser: Browser) => Promise<void>,
): Promise<void> {
  const previousTmp = process.env.TMPDIR
  if (engine === "firefox" && process.platform === "linux") {
    process.env.TMPDIR = await lifecycle.directory(
      process.env.WAFFLE_BROWSER_SHM_ROOT ?? "/dev/shm",
      `waffle-ff-${label}-`,
    )
  }
  let browser: Browser | undefined
  let context: BrowserContext | undefined
  let profile: string | undefined
  try {
    browser = await lifecycle.launch(engine)
    if (engine === "webkit") {
      profile = await lifecycle.directory(lifecycle.scratch, `webkit-${label}-profile-`)
      context = await lifecycle.persistent("webkit", profile)
    } else {
      context = await browser.newContext()
    }
    await body(context, browser)
  } finally {
    await closeContext(lifecycle, context, Boolean(profile))
    if (profile && context) await lifecycle.removeDirectory(profile)
    if (browser) await lifecycle.closeBrowser(browser)
    if (previousTmp === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = previousTmp
  }
}

async function closeContext(
  lifecycle: BrowserRunnerLifecycle,
  context: BrowserContext | undefined,
  persistent: boolean,
): Promise<void> {
  if (!context) return
  if (persistent) {
    await lifecycle.closeContext(context)
    return
  }
  await context.close()
}
