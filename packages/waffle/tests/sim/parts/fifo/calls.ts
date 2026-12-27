/** What the part beside a program does between the two halves of open. */
import { FdFlag } from "../../../../kernel/abi/wire.ts"
import { answerOf, valueOf } from "../../../../kernel/core/reply.ts"
import { Answer, OpenHas, OpenHow } from "../../../../kernel/core/shared-numbers.ts"
import {
  Errno,
  Fifos,
  FileType,
  FOLLOW,
  type Kernel,
  makeFast,
  ROOT_INO,
  WOULD_BLOCK,
} from "../../../kernel/core.ts"
import { offeredBy } from "../../rust/core.ts"
import { ProgramInRust, stagePath } from "../../rust/program.ts"
import { makesOf, removesOf } from "../../rust/removes.ts"
import { fileOf, type Tables, untilAnswered, untilWoken } from "../tables.ts"
import { MODE, PATH, type Visit } from "./plan.ts"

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
  kernel: Kernel,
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

function inTypeScript({ kernel, files }: Tables, slot: number): Calls {
  const fifos = new Fifos(kernel)
  const nodes: Fifos[] = []
  nodes[FileType.FIFO] = fifos
  const fast = makeFast(kernel, files, {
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
    make: () => files.node(ROOT_INO, PATH, FileType.FIFO, MODE, () => 0),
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

/** abi::MAKE_FIFO in the mode of mknod. */
const MAKE_FIFO = 1 << 16
interface Opens {
  open_staged(caller: number, flags: number, how: number, mode: number, bytes: number): number
  finish_open(caller: number, closesWithExec: number): bigint
}

function inRust(kernel: Kernel, slot: number, memory: WebAssembly.Memory): Calls {
  const core = kernel.core!
  const exports = core.kernel as unknown as Opens
  const program = new ProgramInRust(kernel, slot)
  const caller = core.caller(slot)
  const staged = (): number => stagePath(core, PATH)
  const onceFree = (call: () => number): number => {
    let answer = call()
    while (answer === Answer.BUSY) {
      kernel.awaitLock()
      answer = call()
    }
    return answer
  }
  const meet = (): number => {
    const reply = exports.finish_open(caller, 0)
    const answer = answerOf(reply)
    if (answer === Answer.DONE) return valueOf(reply)
    if (answer === Answer.NOT_YET) kernel.parkedAt = valueOf(reply) | 0
    return answer
  }
  return {
    make() {
      const make = makesOf(offeredBy(kernel), memory)
      return onceFree(() => make(caller, staged(), core.stage.byteOffset, MODE | MAKE_FIFO))
    },
    remove() {
      const remove = removesOf(offeredBy(kernel), memory)
      return onceFree(() => remove(caller, staged(), core.stage.byteOffset))
    },
    open(visit, interrupted) {
      const how = visit.access | OpenHow.FOLLOW | (flagsOf(visit) << OpenHow.FD_FLAGS_SHIFT)
      const answer = onceFree(() => exports.open_staged(caller, 0, how, 0, staged()))
      if (answer !== OpenHas.HALF) return answer
      const fd = waitFor(kernel, slot, () => onceFree(meet), interrupted)
      kernel.releaseFiles(slot)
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

export const callsFor = (tables: Tables, slot: number, memory?: WebAssembly.Memory): Calls =>
  memory ? inRust(tables.kernel, slot, memory) : inTypeScript(tables, slot)
