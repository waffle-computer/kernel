import { EAGAIN } from "../../../core/control/errno.ts"
import { Answer } from "../../core.ts"
import { Busy, MapFlag } from "../calls.ts"
import { pause } from "../delivery/table.ts"
import type { WorkerBuffers } from "../delivery/worker.ts"
import { ABSENT } from "../exchange/contract.ts"
import type { MappedThread, MappedThreads } from "./contract.ts"
import type { Row, Rows } from "./rows.ts"

interface Filling {
  readonly rows: Rows
  readonly slot: number
  readonly buffers: Pick<WorkerBuffers, "get" | "request">
  readonly thread: Pick<MappedThread, "fill">
  readonly busyOver: MappedThreads["busyOver"]
}

/**
 * Fills the copies of a program that has moved, or whose child was cut off while it had them. Its only thread waits for that,
 * so nobody else changes the rows that miss something. A thread that comes later finds none of those, while its siblings map and
 * unmap. It throws when it can't, and then the program must not go on.
 */
export async function refill(filling: Filling): Promise<void> {
  const { rows, slot } = filling
  // Those that a second thread is about to map are its own business.
  const missing = MapFlag.Filled | MapFlag.Changing
  for (const row of rows.of(slot)) if (!(row.map.flags & missing)) await fillRow(filling, row)
}

async function fillRow(filling: Filling, row: Row): Promise<void> {
  const { part } = row.map
  for (;;) {
    const buffer = await delivered(filling, part)
    const answer = attempt(filling, row, buffer)
    if (answer === Answer.DONE) return
    if (answer > 0) await filling.busyOver(part, answer)
    else if (answer === -EAGAIN) await pause()
    else throw new Error(`cannot fill a mapping of part ${part} (${answer})`)
  }
}

async function delivered({ buffers }: Filling, part: number): Promise<SharedArrayBuffer> {
  for (;;) {
    const buffer = buffers.get(part)
    if (buffer) return buffer
    const errno = await buffers.request(part)
    if (errno === EAGAIN) await pause()
    else if (errno !== Answer.DONE) throw new Error(`no buffer for part ${part} (${errno})`)
  }
}

/** Never waits with Busy. Answers who has it when that is somebody else. */
function attempt(filling: Filling, { id, map }: Row, buffer: SharedArrayBuffer): number {
  const { rows, slot, buffers, thread } = filling
  const caller = rows.core.caller(slot)
  const { part } = map
  const held = rows.patient((calls) => calls.call("mapping_busy", caller, part, Busy.Take))
  if (held !== Answer.DONE) return held
  let answer = -EAGAIN
  if (buffers.get(part) === buffer) {
    const twin = map.flags & MapFlag.Write ? map.twin : ABSENT
    thread.fill(part, { copy: map.copy, twin, bytes: map.bytes }, buffer)
    answer = rows.patient((calls) => calls.call("mapping_fill", caller, id))
  }
  const released = rows.patient((calls) => calls.call("mapping_busy", caller, part, Busy.Release))
  if (released !== Answer.DONE) throw new Error(`cannot let go of part ${part} (${released})`)
  return answer
}
