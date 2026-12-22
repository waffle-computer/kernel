import type { SleepJoinKey } from "../../../core/control/sleep.js"
import { OwnerControlType } from "../../../proc/owner/message-types.js"
import type { SleepControlMessage } from "../../../proc/owner/service-messages.js"
import type { CapturedImage } from "../../worker/contracts.js"
import type { RuntimeChild } from "../image-records.js"

interface ReceiptHost {
  source(key: SleepJoinKey): RuntimeChild | undefined
  idle(child: RuntimeChild): Promise<boolean>
  send(message: SleepControlMessage): void
}

interface Receipt {
  readonly key: SleepJoinKey
  readonly child: RuntimeChild
  open: boolean
  snapshot?: CapturedImage
  lazyOrdinals?: readonly number[]
}

export function sameJoin(a: SleepJoinKey, b: SleepJoinKey): boolean {
  return (
    a.sourceImageKey === b.sourceImageKey &&
    a.pid === b.pid &&
    a.generation === b.generation &&
    a.attemptId === b.attemptId
  )
}

/** Only the bound Worker's listener supplies the source. Never resolve it from guest data. */
export class SleepReceipts {
  private readonly pending = new Map<number, Receipt>()

  constructor(private readonly host: ReceiptHost) {}

  async begin(joinKey: SleepJoinKey): Promise<void> {
    const child = this.host.source(joinKey)
    const key = joinKey.sourceImageKey
    if (!child || this.pending.has(key)) {
      this.host.send({ type: OwnerControlType.SLEEP_BEGIN_ACK, joinKey, ok: false })
      return
    }
    const receipt: Receipt = { key: joinKey, child, open: false }
    this.pending.set(key, receipt)
    const idle = await this.host.idle(child).catch(() => false)
    if (this.pending.get(key) !== receipt) return
    receipt.open = idle && this.host.source(joinKey) === child
    if (!receipt.open) this.pending.delete(key)
    this.host.send({ type: OwnerControlType.SLEEP_BEGIN_ACK, joinKey, ok: receipt.open })
  }

  async capture(
    child: RuntimeChild,
    joinKey: SleepJoinKey,
    snapshot: CapturedImage,
  ): Promise<void> {
    const receipt = this.pending.get(joinKey.sourceImageKey)
    if (
      !receipt?.open ||
      receipt.child !== child ||
      receipt.snapshot ||
      !sameJoin(receipt.key, joinKey) ||
      snapshot.id !== joinKey.attemptId ||
      this.host.source(joinKey) !== child
    )
      return
    receipt.snapshot = snapshot
    try {
      const { walkOrdinarySnapshot } = await import("../continuation/snapshot.js")
      if (this.pending.get(joinKey.sourceImageKey) !== receipt) return
      const walk = walkOrdinarySnapshot(snapshot, child.continuationPin!.record.rewindMap)
      if (walk.generation !== snapshot.generation || this.host.source(joinKey) !== child)
        throw new Error("Sleep capture is stale")
      receipt.lazyOrdinals = walk.lazyOrdinals
      this.host.send({ type: OwnerControlType.SLEEP_CAPTURE_STORED, joinKey })
    } catch {
      this.close(joinKey)
      this.host.send({ type: OwnerControlType.SLEEP_ABORT, joinKey })
    }
  }

  close(key: SleepJoinKey): Receipt | undefined {
    const receipt = this.pending.get(key.sourceImageKey)
    if (!receipt || !sameJoin(receipt.key, key)) return
    this.pending.delete(key.sourceImageKey)
    return receipt
  }

  retire(child: Pick<RuntimeChild, "ownerImage">): void {
    if (child.ownerImage !== undefined) this.pending.delete(child.ownerImage)
  }

  clear(): void {
    this.pending.clear()
  }
}
