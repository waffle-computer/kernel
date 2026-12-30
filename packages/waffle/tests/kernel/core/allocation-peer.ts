/** Hold a program's first batch while a second fd_allocate passes it. */
import type { Hand } from "../../../../../lab/combined/core/cases.ts"
import { answerOf, valueOf } from "../../../kernel/core/reply.ts"
import { ActsAs, Answer, Step } from "../../../kernel/core/shared-numbers.ts"
import { OpenFlag } from "../../../kernel/tables/files.ts"
import { DISK_OWNER, Errno } from "../../../kernel/tables/layout.ts"
import { Head, PAGE } from "../../../kernel/tables/store.ts"
import { newWorker } from "../world.ts"
import { OwnPage } from "./own-page.ts"
import { TimedCore } from "./checked.ts"
import type { Findings } from "./findings.ts"

interface Allocator {
  allocate(
    caller: number,
    fd: number,
    offset: bigint,
    length: bigint,
    before: number,
    how: number,
    needed: bigint,
    contents: bigint,
    losses: number,
    available: bigint,
  ): bigint
  undo_allocation(
    caller: number,
    fd: number,
    before: number,
    contents: bigint,
    added: bigint,
    maps: number,
  ): number
  let_go(caller: number): number
}

export function firstBatch(f: Findings, h: Hand, fd: number, size: number): () => void {
  const { core } = h.world.kernel
  if (!(core instanceof TimedCore)) throw new Error("missing program core")
  const caller = core.caller(h.task.slot)
  const kernel = core.kernel as unknown as Allocator
  const length = BigInt(size)
  const reply = kernel.allocate(caller, fd, 0n, length, 0, Step.MORE, 0n, 0n, 0, 0n)
  const cursor = valueOf(reply)
  f.equal("first batch", answerOf(reply), Answer.DONE)
  f.isTrue("program has more to reserve", cursor > 0)
  const { stage } = core
  const [needed, contents, added, maps, losses, available] = new BigUint64Array(
    stage.buffer,
    stage.byteOffset,
    6,
  )
  f.isTrue("program filled holes", added !== 0n)
  return () => {
    const how = Step.MORE | Step.LATER
    const next = kernel.allocate(
      caller,
      fd,
      0n,
      length,
      cursor,
      how,
      needed!,
      contents!,
      Number(losses),
      available!,
    )
    f.equal("program lost room", answerOf(next), -Errno.NOSPC)
    const undone = kernel.undo_allocation(caller, fd, cursor, contents!, added!, Number(maps))
    f.equal("program undoes its batch", undone, Answer.DONE)
    f.equal("program releases the file", kernel.let_go(caller), Answer.DONE)
  }
}

/** Interrupt the page between the last close and the reaper taking the lock. */
export function leavePending(f: Findings, h: Hand): void {
  const page = new OwnPage(h.world)
  const { kernel, at, tasks } = h.world
  const { mutex } = newWorker(kernel.memory, at, DISK_OWNER, tasks).kernel
  const path = "/open/gone"
  const acts = ActsAs.Itself
  const handle = page.rust.open(path, OpenFlag.CREAT | OpenFlag.WRITE, 0o644, { acts })!
  f.isTrue("open the temporary file", handle > 0)
  const bytes = new Uint8Array(4 * PAGE).fill(9)
  f.equal("charge four pages", page.rust.write(handle, bytes, 0), bytes.length)
  f.equal("unlink the temporary file", page.rust.unlink(path, { acts }), 0)
  const clock = page.core.needed
  if (!(clock instanceof TimedCore)) throw new Error("missing close clock")
  clock.beforeTime = () => mutex.take()
  f.equal("last close", page.rust.close(handle), 0)
  clock.beforeTime = undefined
  f.isTrue("pages still await cleanup", mutex.held() && h.head(Head.DYING) !== 0)
  mutex.drop()
}
