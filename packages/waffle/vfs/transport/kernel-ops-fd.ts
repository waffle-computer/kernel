import { Errno, VfsErrnoError } from "../errno.js"
import { SyncCaller } from "../engine-helpers.js"
import type { VfsEngine } from "../engine.js"
import {
  FD_RIGHT_LOCK,
  FD_RIGHT_SEEK,
  FD_RIGHT_SYNC,
  FD_RIGHT_WRITE,
  type ProcessFdEntry,
  type ProcessFdTable,
} from "../kernel/index.js"
import { OfdResourceKind } from "../kernel/ofd-resource-kind.js"
import { LockStyle } from "../locks.js"
import type { AttachedLaneState, RequestSnapshot } from "./dispatcher-state.js"
import { FtruncateFlagBit } from "./lane-layout.js"

export interface FdOpsHost {
  readonly engine: VfsEngine
  requireFds(contextKey: AttachedLaneState["activeContextKey"]): ProcessFdTable
  requireFdEntry(state: AttachedLaneState, fd: number, rights: bigint): ProcessFdEntry
  requireVfsEntry(
    state: AttachedLaneState,
    fd: number,
    rights: bigint,
  ): {
    readonly ofd: ProcessFdEntry["ofd"]
    readonly file: Extract<
      ProcessFdEntry["ofd"]["resource"],
      { kind: typeof OfdResourceKind.VFS }
    >["file"]
  }
  finishOk(state: AttachedLaneState, res: bigint, frameLen: number): void
}

export async function handleSeekOp(
  host: FdOpsHost,
  state: AttachedLaneState,
  req: RequestSnapshot,
): Promise<void> {
  const entry = host.requireFdEntry(state, Number(req.arg0), FD_RIGHT_SEEK)
  const whence = (["start", "current", "end"] as const)[req.flags]
  if (!whence) throw new VfsErrnoError(Errno.EINVAL, "Invalid seek whence")
  if (entry.ofd.resource.kind !== OfdResourceKind.VFS) {
    throw new VfsErrnoError(Errno.EINVAL, "Descriptor does not support seek")
  }
  const ofd = entry.ofd
  const file = entry.ofd.resource.file
  ofd.pinIo()
  try {
    host.finishOk(state, await file.seek(req.arg1, whence), 0)
  } finally {
    await ofd.unpinIo()
  }
}

export async function handleFtruncateOp(
  host: FdOpsHost,
  state: AttachedLaneState,
  req: RequestSnapshot,
): Promise<void> {
  const entry = host.requireFdEntry(state, Number(req.arg0), FD_RIGHT_WRITE)
  if ((req.flags & ~FtruncateFlagBit.GROW_ONLY) !== 0) {
    throw new VfsErrnoError(Errno.EINVAL, "Invalid ftruncate flags")
  }
  if (entry.ofd.resource.kind !== OfdResourceKind.VFS) {
    throw new VfsErrnoError(Errno.EINVAL, "Descriptor does not support ftruncate")
  }
  const ofd = entry.ofd
  const file = entry.ofd.resource.file
  const growOnly = (req.flags & FtruncateFlagBit.GROW_ONLY) !== 0
  ofd.pinIo()
  try {
    await file.truncate(req.arg1, growOnly ? { growOnly: true } : undefined)
    host.finishOk(state, 0n, 0)
  } finally {
    await ofd.unpinIo()
  }
}

export async function handleSyncOp(
  host: FdOpsHost,
  state: AttachedLaneState,
  req: RequestSnapshot,
): Promise<void> {
  const fd = Number(req.arg0)
  if (fd >= 0) {
    const { ofd, file } = host.requireVfsEntry(state, fd, FD_RIGHT_SYNC)
    ofd.pinIo()
    try {
      await file.sync()
    } finally {
      await ofd.unpinIo()
    }
  } else {
    await host.engine.syncAll(SyncCaller.GUEST)
  }
  host.finishOk(state, 0n, 0)
}

export async function handleFlockOp(
  host: FdOpsHost,
  state: AttachedLaneState,
  req: RequestSnapshot,
  signal: AbortSignal,
): Promise<void> {
  const fds = host.requireFds(state.activeContextKey)
  const entry = fds.require(Number(req.arg0), FD_RIGHT_LOCK, state.descriptors)
  if (entry.ofd.resource.kind !== OfdResourceKind.VFS) {
    throw new VfsErrnoError(Errno.EINVAL, "flock requires a VFS file descriptor")
  }
  const type = (["unlock", "shared", "exclusive"] as const)[Number(req.arg1)]
  if (!type) throw new VfsErrnoError(Errno.EINVAL, "Invalid flock mode")
  fds.beginLockOp()
  entry.ofd.pinIo()
  try {
    await entry.ofd.resource.file.lock(
      {
        style: LockStyle.FLOCK,
        type,
        wait: (req.flags & 1) === 0,
        signal,
      },
      { pid: fds.lockOwnerPid, fdId: entry.slotId },
    )
    host.finishOk(state, 0n, 0)
  } finally {
    fds.endLockOp()
    await entry.ofd.unpinIo()
  }
}
