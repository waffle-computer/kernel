import { PageRuntimeOwner } from "../../../core/control/page-owner.js"
import { pageLifecycle, type StorageParkPolicy } from "../../../vfs/ownership/page-lifecycle.js"
import type { LeaderRuntime, PresenceStartup } from "../../../vfs/ownership/presence.js"
import { OwnerLossReason, type OwnerLoss } from "../../../vfs/runtime-error.js"
import { VfsOwnerLostError } from "../../../vfs/shared/owner-lost.js"
import { RuntimeStartupStage } from "../../../vfs/shared/startup-stage.js"
import {
  KernelCall,
  KernelNewsKind,
  type KernelNews,
  type KernelRequest,
  type KernelThread,
} from "./light-protocol.js"

type Pending = ReturnType<typeof Promise.withResolvers<boolean>>

/**
 * A runtime with a light kernel. It takes part in the page's lifecycle as a persistent filesystem
 * does, and claims the page as every runtime does.
 */
export class LightRuntime implements LeaderRuntime {
  private readonly owner = new PageRuntimeOwner()
  /** Settles once the page can tell that the kernel Worker is gone. */
  private readonly stopped = Promise.withResolvers<void>()
  private readonly abandoned = new AbortController()
  private readonly asked = new Map<number, Pending>()
  private lastId = 0
  private opening = true
  private gone = false
  private loss: OwnerLoss | undefined
  private disposal: Promise<void> | undefined
  private startup: PresenceStartup | undefined
  private readonly leave: (loss?: OwnerLoss) => void

  constructor(
    private readonly kernel: KernelThread,
    policy: StorageParkPolicy,
  ) {
    kernel.worker.onmessage = ({ data }: MessageEvent<KernelNews>) => this.hear(data)
    kernel.onExit(() => this.exited())
    this.leave = pageLifecycle().watch({
      policy,
      starting: () => this.opening,
      abandonStart: (reason) => this.abandoned.abort(reason),
      park: () => this.ask(KernelCall.PARK),
      reattach: () => this.ask(KernelCall.REATTACH),
      checkpoint: () => this.ask(KernelCall.CHECK),
      check: async () => void (await this.ask(KernelCall.CHECK)),
      stopped: this.stopped.promise,
    })
  }

  async open(startup: PresenceStartup): Promise<void> {
    this.startup = startup
    startup.onStartupStage(RuntimeStartupStage.Opening)
    if (!this.kernel.seen) throw new VfsOwnerLostError("VFS Kernel Worker exited")
    const abort = AbortSignal.any([startup.signal, this.abandoned.signal])
    abort.throwIfAborted()
    abort.addEventListener("abort", () => this.send(KernelCall.CANCEL), { once: true })
    await this.ask(KernelCall.OPEN)
    abort.throwIfAborted()
    this.opening = false
    startup.onStartupStage(RuntimeStartupStage.Ready)
  }

  dispose(): Promise<void> {
    this.disposal ??= this.shutDown()
    return this.disposal
  }

  private async shutDown(): Promise<void> {
    this.opening = false
    this.leave()
    // Its files are deleted: closing them would cost the site the ones made since.
    const mayClose = this.loss?.reason !== OwnerLossReason.StorageLost
    if (mayClose) await this.ask(KernelCall.CLOSE).catch(() => {})
    this.kernel.worker.terminate()
    await this.stopped.promise
    this.owner.release()
  }

  private hear(news: KernelNews): void {
    if (news.kind === KernelNewsKind.STAGE) return this.startup?.onStartupStage(news.stage)
    if (news.kind === KernelNewsKind.LOST) return this.lose(news.loss)
    const pending = this.asked.get(news.id)
    this.asked.delete(news.id)
    if (news.error === undefined) pending?.resolve(news.value)
    else pending?.reject(new Error(news.error))
  }

  private lose(loss: OwnerLoss): void {
    if (this.loss || this.disposal) return
    this.loss = loss
    this.leave(loss)
  }

  private exited(): void {
    this.gone = true
    this.stopped.resolve()
    const error = new VfsOwnerLostError("VFS Kernel Worker exited")
    for (const pending of this.asked.values()) pending.reject(error)
    this.asked.clear()
    this.lose({ reason: OwnerLossReason.Fault, message: error.message })
  }

  private send(call: KernelCall): number {
    this.lastId += 1
    const request: KernelRequest = { id: this.lastId, call }
    if (!this.gone) this.kernel.worker.postMessage(request)
    return request.id
  }

  private ask(call: KernelCall): Promise<boolean> {
    if (this.gone) return Promise.reject(new VfsOwnerLostError("VFS Kernel Worker exited"))
    const pending = Promise.withResolvers<boolean>()
    this.asked.set(this.send(call), pending)
    return pending.promise
  }
}
