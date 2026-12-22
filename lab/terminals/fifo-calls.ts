/** The system calls of FIFOs: `path_mkfifo` in docs/host-abi.md, and the second half of an `open` that waits. */
import { BLOCK } from "../abi/calls.ts"
import { resultOf } from "../abi/imports.ts"
import { Restart, type Seat } from "../abi/placement.ts"
import { byteString, EBADF, EFAULT, EINTR, ENOENT, EPIPE, FT_UNKNOWN, type Guest } from "../abi/wire.ts"
import type { CombinedCalls } from "../combined/calls.ts"
import { P } from "../combined/kernel/layout.ts"
import { type AddedImport, FINISH_OPEN } from "../combined/modules.ts"
import type { Task } from "../combined/task.ts"
import { FileType } from "../files/src/store.ts"
import type { Fifos } from "./kernel/fifos.ts"
import { Kind } from "./kernel/kinds.ts"

const PERMISSIONS = 0o777

export function addFifoCalls(calls: CombinedCalls, fifos: Fifos): void {
  const { kernel } = calls
  calls.nodes[FileType.FIFO] = fifos
  calls.added[Kind.FIFO] = {
    type: FT_UNKNOWN,
    isWhole: true,
    unread: (file) => kernel.held(fifos.pipeOf(file)),
    read: (p, file, into, nonblock) => kernel.readPipe(p.slot, fifos.pipeOf(file), nonblock, into),
    write(p, file, from, nonblock) {
      const n = kernel.writePipe(p.slot, fifos.pipeOf(file), nonblock, from)
      return n === -EPIPE ? calls.brokenPipe(p) : n
    },
  }
}

export function fifoImports(seat: Seat<Task>, guest: Guest, calls: CombinedCalls, fifos: Fifos): Record<string, AddedImport> {
  const { files, kernel } = calls
  return {
    "runtime_fs.path_mkfifo": {
      seldom(dirfd: number, at: number, length: number, mode: number) {
        if (!guest.holds(at >>> 0, length >>> 0)) return EFAULT
        const path = byteString(guest.bytes, at >>> 0, length >>> 0)
        if (path.length === 0) return ENOENT
        const dir = calls.base(seat.proc, dirfd, path)
        const made = dir < 0 ? dir : files.node(dir, path, FileType.FIFO, mode & PERMISSIONS & ~kernel.proc(seat.proc.home, P.Umask), () => 0)
        return resultOf(files.waited(made))
      },
    },
    // The program is told the descriptor only when somebody has the other end open. Until then it is on the seat.
    [FINISH_OPEN]: {
      arity: 0,
      restart: Restart.SYS,
      call() {
        const file = calls.fileOf(seat.proc, seat.progress - 1)
        // Another thread has closed it while a handler ran.
        const result = file < 0 ? EBADF : fifos.meet(seat.proc.slot, file)
        if (result !== BLOCK) seat.progress = 0
        return result
      },
      interrupted() {
        if (calls.fileOf(seat.proc, seat.progress - 1) >= 0) kernel.close(seat.proc.home, seat.progress - 1)
        seat.progress = 0
        return EINTR
      },
    },
  }
}
