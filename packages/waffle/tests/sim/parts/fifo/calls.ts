/** What the part beside a program does between the two halves of open. */
import type { WorkerInRust } from "../../../../kernel/core/host/worker-in-rust.ts"
import { FdFlag } from "../../../../kernel/abi/wire.ts"
import { answerOf, valueOf } from "../../../../kernel/core/reply.ts"
import { Answer, OpenHas, OpenHow } from "../../../../kernel/core/shared-numbers.ts"
import { Errno, WOULD_BLOCK } from "../../../../kernel/tables/layout.ts"
import { offeredBy, onceFree } from "../../rust/core.ts"
import { ProgramInRust, stagePath } from "../../rust/program.ts"
import { removesOf } from "../../rust/removes.ts"
import { untilWoken } from "../tables.ts"
import { PATH, type Visit } from "./plan.ts"
import { makerInRust } from "./scene.ts"

export interface Calls {
  make(): number
  remove(): number
  open(visit: Visit, interrupted: () => boolean): number
  write(fd: number, bytes: Uint8Array): number
  read(fd: number, into: Uint8Array): number
}

const flagsOf = ({ nonblock }: Visit): number => (nonblock ? FdFlag.NONBLOCK : 0)

function waitFor(
  kernel: WorkerInRust,
  slot: number,
  meet: () => number,
  interrupted: () => boolean,
): number {
  for (;;) {
    const answer = meet()
    if (answer !== WOULD_BLOCK) return answer
    if (interrupted()) return -Errno.INTR
    untilWoken(kernel, slot)
    if (interrupted()) return -Errno.INTR
  }
}

interface Opens {
  open_staged(caller: number, flags: number, how: number, mode: number, bytes: number): number
  finish_open(caller: number, closesWithExec: number): bigint
}

export function callsFor(kernel: WorkerInRust, slot: number, memory: WebAssembly.Memory): Calls {
  const core = kernel.changes
  const exports = core.kernel as unknown as Opens
  const program = new ProgramInRust(kernel, slot)
  const caller = core.caller(slot)
  const staged = (): number => stagePath(core, PATH)
  const meet = (): number => {
    const reply = exports.finish_open(caller, 0)
    const answer = answerOf(reply)
    if (answer === Answer.DONE) return valueOf(reply)
    if (answer === Answer.NOT_YET) kernel.parkedAt = valueOf(reply) | 0
    return answer
  }
  return {
    make: () => onceFree(kernel, makerInRust(core, slot, memory)),
    remove() {
      const remove = removesOf(offeredBy(core), memory)
      return onceFree(kernel, () => remove(caller, staged(), core.stage.byteOffset))
    },
    open(visit, interrupted) {
      const how = visit.access | OpenHow.FOLLOW | (flagsOf(visit) << OpenHow.FD_FLAGS_SHIFT)
      const answer = onceFree(kernel, () => exports.open_staged(caller, 0, how, 0, staged()))
      if (answer !== OpenHas.HALF) return answer
      const fd = waitFor(kernel, slot, () => onceFree(kernel, meet), interrupted)
      core.releaseFiles(slot)
      return fd
    },
    write(fd, bytes) {
      const count = program.write(fd, bytes, 0)
      program.endWrite()
      return count
    },
    read: (fd, into) => program.read(fd, into),
  }
}
