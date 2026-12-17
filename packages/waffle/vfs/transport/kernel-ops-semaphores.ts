import { Errno, VfsErrnoError } from "../errno.js"
import { FD_RIGHT_READ, FD_RIGHT_WRITE } from "../kernel/ofd.js"
import { OfdResourceKind } from "../kernel/ofd-resource-kind.js"
import type { FsContext } from "../kernel/process-table.js"
import { ProcessSemaphores } from "../shared/process-semaphores.js"
import type { AttachedLaneState, RequestSnapshot } from "./dispatcher-state.js"
import type { EventOpsHost } from "./kernel-ops-events.js"
import { VfsOpcode } from "./lane-layout.js"

const ATTACH_RIGHTS = FD_RIGHT_READ | FD_RIGHT_WRITE

function lowWord(arg: bigint): number {
  return Number(BigInt.asUintN(32, arg))
}

function requireSemaphores(proc: FsContext): ProcessSemaphores {
  if (!proc.semaphores) throw new VfsErrnoError(Errno.EINVAL, "The process has no open semaphore")
  return proc.semaphores
}

async function attachSemaphore(
  host: EventOpsHost,
  state: AttachedLaneState,
  proc: FsContext,
  fd: number,
): Promise<number> {
  const { ofd, rights } = proc.fds.requireOpened(fd, state.descriptors)
  if (ofd.resource.kind !== OfdResourceKind.VFS)
    throw new VfsErrnoError(Errno.EINVAL, "A semaphore needs a regular file")
  if ((rights & ATTACH_RIGHTS) !== ATTACH_RIGHTS)
    throw new VfsErrnoError(Errno.EACCES, "A semaphore needs a readable and writable descriptor")
  proc.semaphores ??= new ProcessSemaphores(host.engine)
  return proc.semaphores.attach(ofd.resource.file)
}

function takeUnit(
  host: EventOpsHost,
  state: AttachedLaneState,
  proc: FsContext,
  req: RequestSnapshot,
): void {
  const empty = requireSemaphores(proc).tryTake(lowWord(req.arg0))
  if (empty) {
    // In the same turn as the failed try, so that no post falls between the two.
    host.enrollWait(state, empty, lowWord(req.arg1), empty.waiters)
    throw new VfsErrnoError(Errno.EAGAIN, "The semaphore has no unit")
  }
  host.unwatchWait(state, lowWord(req.arg1))
  host.finishOk(state, 0n)
}

/** Dispatch the named-semaphore opcodes. Loaded with the first one. */
export async function dispatchSemaphoreOp(
  host: EventOpsHost,
  state: AttachedLaneState,
  req: RequestSnapshot,
): Promise<boolean> {
  const proc = host.processTable.requireProcess(state.activeContextKey)
  const target = lowWord(req.arg0)
  switch (req.opcode) {
    case VfsOpcode.SEM_ATTACH:
      host.finishOk(state, BigInt(await attachSemaphore(host, state, proc, target)))
      return true
    case VfsOpcode.SEM_DETACH:
      await requireSemaphores(proc).detach(target)
      host.finishOk(state, 0n)
      return true
    case VfsOpcode.SEM_TAKE:
      takeUnit(host, state, proc, req)
      return true
    case VfsOpcode.SEM_POST:
      requireSemaphores(proc).post(target)
      host.finishOk(state, 0n)
      return true
    case VfsOpcode.SEM_VALUE:
      host.finishOk(state, BigInt(requireSemaphores(proc).value(target)))
      return true
    default:
      return false
  }
}
