/**
 * The tool that makes what forked processes go on in. Programs that the build has not prepared need it for their first
 * fork, so the page loads it then, once for all Workers. A `fork` waits for it. So whatever becomes of the request, there
 * is an answer, and after a failure the next `fork` makes a new one.
 */
import {
  compileDriver,
  type DriverFile,
  DownloadTimeout,
} from "../../interrupt/compile-driver.ts"
import { checkCompanionDriver } from "../../interrupt/wafflify.ts"
import { outOfMemory } from "../../proc/start-failure.ts"
import { EIO, ENOMEM } from "../abi/wire.ts"
import type { ToolAnswer, ToolRequest } from "../worker/fork-tool.ts"

/** For the whole file, and also for a second request. A connection can die without a word. */
const LIMIT_MS = 45_000

const portIn = (data: unknown): MessagePort | undefined =>
  (data as Partial<ToolRequest> | undefined)?.forkTool

export interface ForkToolOptions {
  readonly url: URL
  /** Hears once why the file can't be used, before any `fork` fails because of that. */
  readonly onError: (error: unknown) => void
  readonly limitMs?: number | undefined
}
export class ForkTool {
  /** Who waits, and which Worker that is. */
  private readonly waiting = new Map<MessagePort, Worker>()
  private loading: AbortController | undefined
  private file: DriverFile | undefined
  /** The browser may have kept an answer that was wrong. */
  private bypassCache = false
  constructor(private readonly options: ForkToolOptions) {}

  /** Call it before anybody else listens to the Worker. */
  serve(worker: Worker): void {
    worker.addEventListener("message", (event: MessageEvent<unknown>) => {
      const port = portIn(event.data)
      if (!port) return
      event.stopImmediatePropagation()
      this.ask(port, worker)
    })
  }
  /** This Worker was ended. */
  forget(worker: Worker): void {
    for (const [port, owner] of Array.from(this.waiting)) if (owner === worker) this.leave(port)
  }
  private ask(port: MessagePort, worker: Worker): void {
    if (this.file) return this.give(port, this.file)
    this.waiting.set(port, worker)
    port.onmessage = () => this.leave(port)
    if (!this.loading) void this.load()
  }
  /** What nobody waits for is given up, and that is no failure. */
  private leave(port: MessagePort): void {
    port.close()
    this.waiting.delete(port)
    if (this.waiting.size > 0) return
    this.loading?.abort()
    this.loading = undefined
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
    const file = await compileDriver(this.options.url, { signal, bypassCache })
    checkCompanionDriver(file)
    return file
  }
  private arrived(file: DriverFile): void {
    this.file = file
    for (const port of this.takeWaiting()) this.give(port, file)
  }
  private failed(error: unknown): void {
    this.bypassCache = true
    this.loading = undefined
    const isMemory = outOfMemory(error)
    try {
      if (!isMemory) this.options.onError(error)
    } finally {
      const answer: ToolAnswer = { errno: isMemory ? ENOMEM : EIO }
      for (const port of this.takeWaiting()) this.answer(port, answer)
    }
  }
  private takeWaiting(): readonly MessagePort[] {
    const ports = Array.from(this.waiting.keys())
    this.waiting.clear()
    return ports
  }
  private give(port: MessagePort, { module, url, status }: DriverFile): void {
    this.answer(port, { module, url: url.href, status })
  }
  private answer(port: MessagePort, answer: ToolAnswer): void {
    port.postMessage(answer)
    port.close()
  }
}
