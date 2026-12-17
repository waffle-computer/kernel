import { EAGAIN, EBADF, EISDIR, ENOSYS, EPIPE } from "../../core/control/errno.js"
import type { Resource, Stream } from "../../core/descriptors.js"
import { FDFLAG_APPEND } from "../../core/fd-flags.js"
import type { FileSystem } from "../../core/filesystem.js"
import { NodeKinds } from "../../core/node-kinds.js"
import { statusFlags } from "../../core/wasi/status-flags.js"
import { typedArrayLength } from "../intrinsics.ts"

// `runtime_proc.read` and `write`: one immediate transfer that never blocks.

/** The filesystem's immediate calls, where it has them. */
interface ImmediateFileSystem extends FileSystem {
  tryRead?(handle: number, chunks: readonly Uint8Array[]): number
  tryWrite?(handle: number, chunks: readonly Uint8Array[]): number
  tryAppend?(
    handle: number,
    chunks: readonly Uint8Array[],
  ): { written: number; offset: number } | number
}

type FileResource = Extract<Resource, { kind: "file" }>

export interface TransferHost {
  readonly fs: FileSystem
  /** Publishes `SIGPIPE` for a write to a broken pipe or socket. */
  readonly raiseSigpipe?: () => void
}

/** Move `bytes` to or from `resource`. Returns the byte count or a negative WASI errno. */
export function transferBytes(
  host: TransferHost,
  write: boolean,
  resource: Resource,
  bytes: Uint8Array,
): number {
  // `withDescriptor` already refused a path-only descriptor, which has no right to transfer.
  if (resource.kind === NodeKinds.PATH) return -EBADF
  if (resource.kind === NodeKinds.DIRECTORY) return -EISDIR
  // An empty socket write still sends, and kernel event FDs require exact minimum byte sizes (EINVAL).
  const kernelDevice = resource.kind === NodeKinds.DEVICE && resource.kernelHandle !== undefined
  if (
    typedArrayLength(bytes) === 0 &&
    !kernelDevice &&
    (!write || resource.kind !== NodeKinds.SOCKET)
  ) {
    return 0
  }
  if (resource.kind === NodeKinds.FILE) return transferFileBytes(host.fs, write, resource, bytes)
  return transferStreamBytes(host, write, resource, bytes)
}

function transferStreamBytes(
  host: TransferHost,
  write: boolean,
  stream: Stream,
  bytes: Uint8Array,
): number {
  if (write && stream.tryWrite) {
    const result = stream.tryWrite([bytes])
    if (
      result === -EPIPE &&
      !stream.suppressSigpipe &&
      (stream.kind === NodeKinds.PIPE || stream.kind === NodeKinds.SOCKET)
    ) {
      host.raiseSigpipe?.()
    }
    return result
  }
  if (!write && stream.tryRead) return stream.tryRead([bytes])
  // readiness describes availability, not whether read/write may enter a blocking callback.
  // A terminal backed only by preview1 stdin must opt into the immediate I/O contract.
  return stream.kind === NodeKinds.TERMINAL ? -EAGAIN : -ENOSYS
}

/**
 * Move `bytes` to or from a regular file. A write first reads the status flags, which throws
 * `DescriptorSlotChanged` when another thread replaced the descriptor.
 */
export function transferFileBytes(
  files: FileSystem,
  write: boolean,
  resource: FileResource,
  bytes: Uint8Array,
): number {
  const fs: ImmediateFileSystem = files
  if (!write) {
    return fs.tryRead ? fs.tryRead(resource.handle, [bytes]) : fs.read(resource.handle, [bytes])
  }
  const liveFlags = statusFlags(fs, resource.handle)
  const isAppend = liveFlags !== undefined ? (liveFlags & FDFLAG_APPEND) !== 0 : resource.append
  if (isAppend) {
    const result = fs.tryAppend
      ? fs.tryAppend(resource.handle, [bytes])
      : fs.append(resource.handle, [bytes])
    return typeof result === "number" ? result : result.written
  }
  return fs.tryWrite ? fs.tryWrite(resource.handle, [bytes]) : fs.write(resource.handle, [bytes])
}
