/**
 * The tool that makes what forked processes go on in. Programs that the build has not prepared need it for their first
 * fork, so the page loads it then, once for all Workers. A `fork` waits for it. So whatever becomes of the request, there
 * is an answer, and after a failure the next `fork` makes a new one.
 */
import { compileDriver, type DriverFile, DownloadTimeout } from "../../interrupt/compile-driver.ts"
import { checkCompanionDriver } from "../../interrupt/wafflify.ts"
import { outOfMemory } from "../../proc/start-failure.ts"
import { EIO, ENOMEM } from "../abi/wire.ts"
import type { ToolAnswer, ToolReply, ToolRequest } from "../worker/fork-tool.ts"

/** For the whole file, and also for a second request. A connection can die without a word. */
const LIMIT_MS = 45_000

export interface ForkToolOptions {
  /** Read only when a program forks, because a test makes a system where there is no page. */
  readonly url: () => URL
  /** Hears once why the file can't be used, before any `fork` fails because of that. */
  readonly onError: (error: unknown) => void
  readonly limitMs?: number | undefined
}
export class ForkTool {
  /** Who waits, and for which of its requests. */
  private readonly waiting = new Map<Worker, number>()
  private loading: AbortController | undefined
  private file: DriverFile | undefined
  /** The browser may have kept an answer that was wrong. */
  private bypassCache = false
  constructor(private readonly options: ForkToolOptions) {}

  /** What a Worker says about its requests. */
  hear(worker: Worker, { forkTool: request, isOver }: ToolRequest): void {
    if (!isOver) return this.ask(worker, request)
    if (this.waiting.get(worker) === request) this.forget(worker)
  }
  /** This Worker has ended, or doesn't wait any more. What nobody waits for is given up, and that is no failure. */
  forget(worker: Worker): void {
    if (!this.waiting.delete(worker) || this.waiting.size > 0) return
    this.loading?.abort()
    this.loading = undefined
  }
  private ask(worker: Worker, request: number): void {
    this.waiting.set(worker, request)
    if (this.file) return this.give(this.file)
    if (!this.loading) void this.load()
  }
  private async load(): Promise<void> {
    const loading = new AbortController()
    this.loading = loading
    const { limitMs = LIMIT_MS } = this.options
    const timer = setTimeout(() => loading.abort(new DownloadTimeout(limitMs)), limitMs)
    try {
      this.arrived(await this.download(loading.signal))
    } catch (error) {
      if (this.loading === loading) this.failed(error)
    } finally {
      clearTimeout(timer)
      if (this.loading === loading) this.loading = undefined
    }
  }
  private async download(signal: AbortSignal): Promise<DriverFile> {
    const { bypassCache } = this
    const file = await compileDriver(this.options.url(), { signal, bypassCache })
    checkCompanionDriver(file)
    return file
  }
  private arrived(file: DriverFile): void {
    this.file = file
    this.give(file)
  }
  private failed(error: unknown): void {
    this.bypassCache = true
    this.loading = undefined
    const isMemory = outOfMemory(error)
    try {
      if (!isMemory) this.options.onError(error)
    } finally {
      this.answer({ errno: isMemory ? ENOMEM : EIO })
    }
  }
  private give({ module, url, status }: DriverFile): void {
    this.answer({ module, url: url.href, status })
  }
  /** To all who wait. */
  private answer(answer: ToolAnswer): void {
    const all = Array.from(this.waiting)
    this.waiting.clear()
    for (const [worker, forkTool] of all)
      worker.postMessage({ forkTool, answer } satisfies ToolReply)
  }
}
