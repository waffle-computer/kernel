import { existsSync } from "node:fs"
import { rm } from "node:fs/promises"
import { join } from "node:path"
import type { BrowserContext, BrowserType, Page } from "playwright"
import {
  openUnlessTornDown,
  type InterruptCleanupStep,
} from "../testing/interrupt-browser-runner-control.js"

/** A hang limit: a busy machine can take more than 10 s to start a browser. */
const BROWSER_LAUNCH_MS = 45_000
/** Teardown waits for a launch in progress, so this outlasts one. The browser supervisor ends a
 * runner that has not finished 65 s after it was told to stop. */
const BROWSER_CLOSE_GRACE_MS = BROWSER_LAUNCH_MS + 10_000

/** The browser context, listener and scratch directory a browser runner owns until teardown. */
export class BrowserRunnerResources {
  scratch: string | undefined
  context: BrowserContext | undefined
  contextCreation: Promise<BrowserContext> | undefined
  server: { stop(closeActiveConnections?: boolean): unknown } | undefined

  /** Opens the engine's persistent profile in the scratch directory and returns its first page,
   * unless teardown has begun. The page logs the console errors it sees. */
  async openPage(engine: BrowserType, name: string, tornDown: () => boolean): Promise<Page> {
    if (!this.scratch) throw new Error("scratch missing")
    const profile = join(this.scratch, `profile-${name}`)
    this.contextCreation = openUnlessTornDown(tornDown, () =>
      engine.launchPersistentContext(profile, { headless: true, timeout: BROWSER_LAUNCH_MS }),
    )
    const context = await this.contextCreation
    this.context = context
    const page = context.pages()[0] ?? (await context.newPage())
    page.on("console", (message) => {
      if (message.type() === "error") console.error(message.text())
    })
    return page
  }

  async closeContext(): Promise<void> {
    await this.context?.close()
    this.context = undefined
    this.contextCreation = undefined
  }

  /** Closes the browser, then stops the listener, then removes the scratch directory. */
  cleanupSteps(): InterruptCleanupStep[] {
    return [
      {
        name: "browserClosed",
        timeoutMs: BROWSER_CLOSE_GRACE_MS,
        run: async () => {
          const owned = this.context ?? (await this.contextCreation?.catch(() => undefined))
          await owned?.close()
          this.context = undefined
          this.contextCreation = undefined
        },
      },
      { name: "listenerStopped", run: () => void this.server?.stop(true) },
      {
        name: "scratchRemoved",
        run: async () => {
          const scratch = this.scratch
          if (!scratch) return
          if (this.context) throw new Error("browser context still open; scratch kept")
          await rm(scratch, { recursive: true, force: true })
          if (existsSync(scratch)) throw new Error(`${scratch} still exists`)
        },
      },
    ]
  }
}

/** Runs each engine in turn, records its result, and marks the run ok once all have passed. */
export async function runBrowserEngines<Engine extends string>(
  names: readonly Engine[],
  results: Record<string, unknown>,
  run: (name: Engine) => Promise<unknown>,
): Promise<void> {
  const engineResults: Record<string, unknown> = {}
  results.engines = engineResults
  for (const name of names) {
    engineResults[name] = await run(name)
    console.log(JSON.stringify({ engine: name, ok: true }))
  }
  results.ok = true
}
