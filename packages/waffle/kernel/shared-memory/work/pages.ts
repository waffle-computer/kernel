import { EAGAIN, EIO, ENOMEM } from "../../../core/control/errno.ts"
import { Answer } from "../../core/shared-numbers.ts"
import { type MappingCalls, Pages, PartState } from "../calls.ts"
import { PageProgress, PageTransfer } from "../pages/transfer.ts"
import type { Steps, WorkHost } from "./contract.ts"
import { askDisk, brought, diskOver, locked } from "./waiting.ts"

const FROM_THE_FIRST = 0

type Host = Pick<WorkHost, "core" | "buffers" | "tryStack">

/** Why a part in one of these states gets no bytes any more. */
const LOST: Readonly<Record<number, number>> = {
  [PartState.Refused]: ENOMEM,
  [PartState.None]: EIO,
  [PartState.Leaving]: EIO,
}

/** Brings the buffers of parts here and fills them. A mapping of the caller keeps each part. */
export class PartPages {
  constructor(
    private readonly host: Host,
    private readonly calls: MappingCalls,
  ) {}

  /** The buffer once the part has all its bytes, or an errno. */
  *full(caller: number, part: number): Steps<SharedArrayBuffer | number> {
    const { calls, host } = this
    const { buffers } = host
    for (;;) {
      const state = locked(host.core, () => calls.call("mapping_part", caller, part))
      if (state < 0) return -state
      const lost = LOST[state]
      if (lost !== undefined) return lost
      const buffer = buffers.get(part)
      if (buffer && state === PartState.Full) return buffer
      if (!buffer || state !== PartState.Ready) {
        // The state of a part doesn't say whether the memory is torn.
        const first = locked(host.core, () => calls.call("mapping_copy", caller, FROM_THE_FIRST))
        if (first < 0) return -first
        yield { part }
        continue
      }
      const errno = yield* this.transfer(caller, part, Pages.Load, buffer)
      if (errno !== 0 && errno !== EAGAIN) return errno
    }
  }

  /** The same for a program that will store there: the file has to have room for that. 0 or an errno. */
  *ready(caller: number, part: number, writes: boolean): Steps<number> {
    for (;;) {
      const buffer = yield* this.full(caller, part)
      if (typeof buffer === "number") return buffer
      if (!writes) return 0
      const errno = yield* this.transfer(caller, part, Pages.Reserve, buffer)
      if (errno !== EAGAIN) return errno
    }
  }

  /** One pass. EAGAIN when the part has to be looked at again. */
  private *transfer(
    caller: number,
    part: number,
    action: Pages,
    buffer: SharedArrayBuffer,
  ): Steps<number> {
    const { calls, host } = this
    let hasAsked = false
    const pass = new PageTransfer({
      calls,
      caller,
      part,
      action,
      buffer,
      current: (id) => host.buffers.get(id),
      capture: (by, asked) => {
        hasAsked = true
        return askDisk(host.core, by, asked)
      },
    })
    try {
      return yield* this.finish(caller, part, pass)
    } finally {
      // The buffer has the bytes by now, or nobody wants them.
      if (hasAsked) diskOver(host.core, caller)
    }
  }
  private *finish(caller: number, part: number, pass: PageTransfer<bigint>): Steps<number> {
    const { host } = this
    for (;;) {
      host.tryStack()
      const result = pass.step()
      if (result === PageProgress.More) yield { turn: true }
      else if (result === Answer.BUSY) host.core.around.awaitLock()
      else if (typeof result === "number") return Math.abs(result)
      else if ("holder" in result) yield { part, holder: result.holder }
      else {
        const errno = yield* brought(host.core, caller, result.need)
        if (errno !== 0) return errno
      }
    }
  }
}
