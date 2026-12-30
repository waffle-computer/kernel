/** What the part beside a program does between the two halves of open. */
import type { WorkerInRust } from "../../../../kernel/core/host/worker-in-rust.ts"
import type { WorkerKernel } from "../../../../kernel/worker/task/binding.ts"
import { FdFlag } from "../../../../kernel/abi/wire.ts"
import { answerOf, valueOf } from "../../../../kernel/core/reply.ts"
import { Answer, OpenHas, OpenHow } from "../../../../kernel/core/shared-numbers.ts"
import { Errno, WOULD_BLOCK } from "../../../../kernel/tables/layout.ts"
import { Fifos } from "../../../kernel/core.ts"
import { FileType, ROOT_INO } from "../../../../kernel/tables/files.ts"
import { FOLLOW } from "../../../../kernel/abi/file-calls.ts"
import { offeredBy, onceFree } from "../../rust/core.ts"
import { ProgramInRust, stagePath } from "../../rust/program.ts"
import { removesOf } from "../../rust/removes.ts"
import {
  fastCallsOf,
  fileOf,
  type Tables,
  untilAnswered,
  untilWoken,
  type WithFiles,
} from "../tables.ts"
import { PATH, type Visit } from "./plan.ts"
import { makeFifo, makerInRust } from "./scene.ts"

interface Calls {
  make(): number
  remove(): number
  open(visit: Visit, interrupted: () => boolean): number
  write(fd: number, bytes: Uint8Array): number
  read(fd: number, into: Uint8Array): number
}

const flagsOf = ({ nonblock }: Visit): number => (nonblock ? FdFlag.NONBLOCK : 0)
const path = new DataView(Uint8Array.from(PATH, (letter) => letter.charCodeAt(0)).buffer)

function waitFor(
  kernel: WorkerKernel,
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

function inTypeScript(tables: WithFiles, slot: number): Calls {
  const { kernel, files } = tables
  const fifos = new Fifos(kernel)
  const nodes: Fifos[] = []
  nodes[FileType.FIFO] = fifos
  const fast = fastCallsOf(tables, {
    nodes,
    devices: new Map(),
    deviceStats: new Map(),
    halfOpen: 0,
    wanted: 0,
    image: {
      findAt: () => {
        throw new Error("no image in a FIFO run")
      },
    },
    reopen() {
      throw new Error("no descriptors in /proc in a FIFO run")
    },
  })
  const pipe = (fd: number) => fifos.pipeOf(fileOf(kernel, slot, fd))
  let nonblock = false
  return {
    make: () => makeFifo(files),
    remove: () => files.unlink(ROOT_INO, PATH),
    open(visit, interrupted) {
      nonblock = visit.nonblock
      const fd = fast.openPath(
        slot,
        path,
        PATH.length,
        ROOT_INO,
        0,
        PATH.length,
        FOLLOW,
        0,
        visit.access,
        flagsOf(visit),
        0,
        0,
      )
      if (fd < 0) return fd
      const file = fileOf(kernel, slot, fd)
      const answer = waitFor(kernel, slot, () => fifos.meet(slot, file), interrupted)
      if (answer === 0) return fd
      kernel.close(slot, fd)
      return answer
    },
    write: (fd, bytes) => kernel.writePipe(slot, pipe(fd), nonblock, bytes),
    read: (fd, into) =>
      untilAnswered(kernel, slot, () => kernel.readPipe(slot, pipe(fd), nonblock, into)),
  }
}

interface Opens {
  open_staged(caller: number, flags: number, how: number, mode: number, bytes: number): number
  finish_open(caller: number, closesWithExec: number): bigint
}

function inRust(kernel: WorkerInRust, slot: number, memory: WebAssembly.Memory): Calls {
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

export const callsFor = (
  { kernel, files }: Tables,
  slot: number,
  memory?: WebAssembly.Memory,
): Calls => (files ? inTypeScript({ kernel, files }, slot) : inRust(kernel, slot, memory!))
