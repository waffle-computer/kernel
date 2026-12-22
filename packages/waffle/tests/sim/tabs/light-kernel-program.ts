import { acquireWorkspaceLock, WorkspaceBusy } from "../../../vfs/diskfs/workspace-lock.js"
import { Errno, isVfsErrnoError, VfsErrnoError } from "../../../vfs/errno.js"
import { OwnerLossReason, type OwnerLoss } from "../../../vfs/runtime-error.js"
import { RuntimeStartupStage } from "../../../vfs/shared/startup-stage.js"
import {
  KernelCall,
  KernelNewsKind,
  KernelStep,
  WORKSPACE,
  type KernelFiles,
  type KernelNews,
  type KernelRequest,
} from "./light-protocol.js"

/** How long files that another Worker still has are waited for, and how often they are tried. */
const HANDOFF_MS = 20_000
const HANDOFF_RETRY_MS = 50

function pause(ms: number): Promise<void> {
  return ms === 0 ? Promise.resolve() : new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Stands in for the kernel Worker: it has no filesystem, but takes the workspace lock and the files,
 * parks and comes back by the same rules, and tells its page of each in the same order.
 */
class LightKernel {
  private release: (() => void) | undefined
  private readonly opening = new AbortController()
  /** Aborts a park that still has the files. */
  private parking: AbortController | undefined
  private parkWanted = false
  /** The mark this kernel left in the files, while they are parked. */
  private parkedWith: string | undefined
  private ended = false
  private turn: Promise<unknown> = Promise.resolve()

  constructor(
    private readonly page: MessagePort,
    private readonly files: KernelFiles,
  ) {}

  receive({ id, call }: KernelRequest): void {
    if (call === KernelCall.CANCEL) {
      this.opening.abort(new VfsErrnoError(Errno.ECANCELED, "The start was cancelled"))
      return
    }
    this.perform(call).then(
      (value) => this.tell({ kind: KernelNewsKind.ANSWER, id, value }),
      (error: unknown) =>
        this.tell({ kind: KernelNewsKind.ANSWER, id, value: false, error: String(error) }),
    )
  }

  private perform(call: Exclude<KernelCall, typeof KernelCall.CANCEL>): Promise<boolean> {
    switch (call) {
      case KernelCall.OPEN:
        return this.open()
      case KernelCall.PARK:
        this.parkWanted = true
        return this.inTurn(() => this.park())
      case KernelCall.REATTACH:
        this.parkWanted = false
        this.parking?.abort()
        return this.inTurn(() => this.reattach())
      case KernelCall.CHECK:
        return this.check()
      case KernelCall.CLOSE:
        return this.close()
    }
  }

  /** Parks and reattaches run one at a time. */
  private inTurn(step: () => Promise<boolean>): Promise<boolean> {
    const next = this.turn.then(step, step)
    this.turn = next.catch(() => {})
    return next
  }

  private async open(): Promise<boolean> {
    await pause(this.files.pace(KernelStep.BOOT))
    this.release = await this.acquire()
    this.tell({ kind: KernelNewsKind.STAGE, stage: RuntimeStartupStage.LockAcquired })
    await this.takeFiles()
    await pause(this.files.pace(KernelStep.MOUNT))
    return true
  }

  private async acquire(): Promise<() => void> {
    const { signal } = this.opening
    try {
      return await acquireWorkspaceLock(WORKSPACE, WorkspaceBusy.ERROR, signal)
    } catch (error) {
      if (!isBusy(error)) throw error
    }
    this.tell({ kind: KernelNewsKind.STAGE, stage: RuntimeStartupStage.LockWaiting })
    return acquireWorkspaceLock(WORKSPACE, WorkspaceBusy.WAIT, signal)
  }

  private async takeFiles(): Promise<void> {
    await this.untilFree()
    if (this.ended) throw new Error("The kernel closed while it opened")
    this.files.open()
    this.files.stamp()
  }

  /** The Worker that had the files may be gone before the browser has freed them. */
  private async untilFree(): Promise<void> {
    for (let waited = 0; this.files.busy && !this.ended; waited += HANDOFF_RETRY_MS) {
      if (waited >= HANDOFF_MS) throw new Error("The workspace's files stay held")
      await pause(HANDOFF_RETRY_MS)
    }
  }

  private async park(): Promise<boolean> {
    if (this.ended) throw new Error("The kernel is closed")
    if (this.parkedWith !== undefined) return true
    if (!this.parkWanted) return false
    const cancel = new AbortController()
    this.parking = cancel
    await pause(this.files.pace(KernelStep.COMMIT))
    this.parking = undefined
    if (cancel.signal.aborted || this.ended) return false
    if (!this.files.own) return this.lose(storageLost())
    this.parkedWith = this.files.stamp()
    await pause(this.files.pace(KernelStep.DETACH))
    this.letGo()
    await pause(this.files.pace(KernelStep.REPORT))
    return true
  }

  private async reattach(): Promise<boolean> {
    if (this.ended) throw new Error("The kernel is closed")
    if (this.parkedWith === undefined) return true
    try {
      this.release = await acquireWorkspaceLock(WORKSPACE, WorkspaceBusy.ERROR, undefined)
    } catch (error) {
      return this.lose(isBusy(error) ? superseded() : fault(error))
    }
    if (this.ended) return this.letGoLate()
    await pause(this.files.pace(KernelStep.REOPEN))
    try {
      if (this.files.exist) await this.untilFree()
    } catch (error) {
      return this.lose(fault(error))
    }
    if (this.ended) return this.letGoLate()
    if (!this.files.exist) return this.lose(storageLost())
    if (this.files.token !== this.parkedWith) return this.lose(superseded())
    this.files.open()
    this.parkedWith = undefined
    return true
  }

  /** Closed while it came back: nothing else frees what it took meanwhile. */
  private letGoLate(): never {
    this.letGo()
    throw new Error("The kernel closed while it came back")
  }

  private async check(): Promise<boolean> {
    if (this.ended || this.parkedWith !== undefined || !this.release)
      throw new Error("The kernel cannot read its files now")
    return this.files.own ? true : this.lose(storageLost())
  }

  /** What came of a park, a return or a check that found the workspace lost. */
  private lose(loss: OwnerLoss): never {
    this.ended = true
    // Closing files that the browser deleted would delete the ones made since. They go with the Worker.
    if (loss.reason !== OwnerLossReason.StorageLost || this.parkedWith !== undefined) this.letGo()
    this.tell({ kind: KernelNewsKind.LOST, loss })
    throw new Error(loss.message)
  }

  private async close(): Promise<boolean> {
    this.ended = true
    this.opening.abort(new VfsErrnoError(Errno.ECANCELED, "The kernel closed"))
    this.parking?.abort()
    this.letGo()
    return true
  }

  /** Files first, then the lock. */
  private letGo(): void {
    this.files.close()
    this.release?.()
    this.release = undefined
  }

  private tell(news: KernelNews): void {
    this.page.postMessage(news)
  }
}

function isBusy(error: unknown): boolean {
  return isVfsErrnoError(error) && error.errno === Errno.EBUSY
}

function superseded(): OwnerLoss {
  return { reason: OwnerLossReason.Superseded, message: "Another owner had the workspace" }
}

function storageLost(): OwnerLoss {
  return { reason: OwnerLossReason.StorageLost, message: "The workspace's files are gone" }
}

function fault(error: unknown): OwnerLoss {
  return { reason: OwnerLossReason.Fault, message: String(error) }
}

export function serve(scope: MessagePort, files: KernelFiles): void {
  const kernel = new LightKernel(scope, files)
  scope.onmessage = ({ data }: MessageEvent<KernelRequest>) => kernel.receive(data)
}
