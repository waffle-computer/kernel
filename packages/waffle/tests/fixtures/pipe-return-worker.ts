import { PipeDirection } from "../../core/slot-kind.js"
import { KERNEL_FIFO_HOLDER_PID as HOLDER } from "../../proc/identity.js"
import type { PipeSharedHandle } from "../../proc/pipes.js"
import { ReturnStep, awaitStep, reachStep, type ReturnRequest } from "./pipe-return-steps.ts"

const interleave = import("./pipe-interleave.ts")
const cell = () => new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)

/** A FIFO writer that returns on its own thread, as in production: it opens the write end again,
 * stops where the slot's incarnation has just advanced, then writes once and closes. */
self.onmessage = async ({ data }: MessageEvent<ReturnRequest<PipeSharedHandle>>) => {
  const { PipeRealm } = await interleave
  const { handle, gate, bytes } = data
  const realm = new PipeRealm()
  const shared = new realm.pipes.SharedPipe(handle)
  self.postMessage("ready")
  awaitStep(gate, ReturnStep.OPEN)
  realm.pause("reclaim.advanced", () => {
    reachStep(gate, ReturnStep.ADVANCED)
    awaitStep(gate, ReturnStep.WRITE)
  })
  const never = new AbortController().signal
  const reservation = await shared.reopenHolderSlot(HOLDER, PipeDirection.WRITE, never)
  const writer = shared.bind(reservation!, cell(), cell())
  const written = writer.tryWrite([bytes])
  writer.close()
  reachStep(gate, ReturnStep.CLOSED)
  self.postMessage(written)
}
