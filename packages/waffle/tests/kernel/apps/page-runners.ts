/**
 * The page's own part of programs behind lanes. Their Workers and the browser's locks are played, so a test can end such a Worker as
 * the browser does: its lock is free, and nobody says a word.
 */
import { Runners } from "../../../kernel/page/runners.ts"
import type { RunnerSetup } from "../../../kernel/lane/messages.ts"
import type { SuspendHost } from "../../../kernel/worker/suspend-host.ts"
import { KeptLock } from "../../../store/disk/web-locks.ts"
import { pageFor } from "../check.ts"
import { PlayedLocks, PlayedWorker } from "../page/played.ts"
import type { Plan } from "./lane-page.ts"

/** Takes its lock and says so. The test plays its program. */
class PlayedRunner extends PlayedWorker {
  /** The browser lets it go on when the page ends it, as one that stands still. */
  isSlow = false
  override terminate(): void {
    if (!this.isSlow) super.terminate()
  }
  override postMessage(setup: RunnerSetup): void {
    if (!("lane" in setup)) return
    super.postMessage({ setup })
    queueMicrotask(() => this.onmessage!({ data: { here: true } }))
  }
}
export class PageRunners {
  /** By the number of the runner. */
  private readonly workers: PlayedRunner[] = []
  private readonly locks = new PlayedLocks()
  private readonly ended = new AbortController()
  private runners!: Runners
  /** The page has the tables from now on. */
  readonly between = ({ files }: SuspendHost): void => {
    const { page: kernel } = pageFor(files)
    this.runners = new Runners({
      kernel,
      bell: kernel.bell!,
      source: () => {
        const worker = new PlayedRunner()
        this.workers.push(worker)
        return worker as unknown as Worker
      },
      counted: undefined,
      locks: this.locks,
      pageLock: new KeptLock(this.locks, "page"),
      onNeedsReload: (error) => this.fail(error),
      onError: (error) => this.fail(error),
      ended: this.ended.signal,
    })
  }
  readonly wanted: Plan["wanted"] = ({ send }, number, init) => {
    this.runners.start(number, init, send)
    return undefined
  }
  private fail(error: unknown): never {
    throw error
  }
  /** The browser ends the Worker of this runner. */
  lose(runner: number): void {
    this.workers[runner]!.vanish()
  }
  /** The page ends it, and the browser does so only with `lose`. */
  endSlowly(runner: number): void {
    this.workers[runner]!.isSlow = true
    this.runners.end(runner)
  }
  close(): void {
    this.ended.abort()
    this.runners.stop()
  }
}
