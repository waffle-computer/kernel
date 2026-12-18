import { EAGAIN, EBADF, EISDIR, ENOSYS, EPIPE, ESTALE } from "../../core/control/errno.js"
import {
  descriptorKernelFd,
  type Descriptor,
  type Resource,
  type Stream,
} from "../../core/descriptors.js"
import { FDFLAG_APPEND } from "../../core/fd-flags.js"
import type { FileSystem } from "../../core/filesystem.js"
import { NodeKinds } from "../../core/node-kinds.js"
import { DescriptorSlotChanged } from "../../core/relay/endpoint.js"
import { statusFlags } from "../../core/wasi/status-flags.js"
import { isInstance, typedArrayLength } from "../intrinsics.ts"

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

/**
 * `transferBytes` on a descriptor that was just looked up, without a grant scope. `undefined` when
 * another thread may have replaced the descriptor, or when the transfer needs the scope. The caller
 * then looks the descriptor up again, so `undefined` is returned only for a transfer that moved
 * nothing:
 * - a pipe end of this image answers `EBADF` before the one atomic step that publishes or consumes
 *   its bytes. A partial transfer took that step, so it returns its count;
 * - the kernel compares the slot of an event descriptor before it acts, and answers `ESTALE`;
 * - a file write reads its status flags first, and only that read can be refused. The transfer
 *   names no slot, so the kernel acts on whatever file is there.
 */
export function transferDirect(
  host: TransferHost,
  write: boolean,
  resource: Resource,
  bytes: Uint8Array,
): number | undefined {
  // A pipe end of another image maps its ring only under a grant scope.
  if (resource.kind === NodeKinds.PIPE && resource.kernelHandle !== undefined) return undefined
  try {
    const result = transferBytes(host, write, resource, bytes)
    return result === -ESTALE || result === -EBADF ? undefined : result
  } catch (error) {
    if (!isInstance(error, DescriptorSlotChanged)) throw error
    return undefined
  }
}

/**
 * `transferBytes` inside `entry`'s grant scope. The scope refuses a replaced descriptor for the
 * kernel's transfers. A pipe end of this image never asks the kernel, so its `EBADF` is turned into
 * the same refusal here.
 */
export function transferSelected(
  host: TransferHost,
  write: boolean,
  entry: Descriptor,
  bytes: Uint8Array,
): number {
  const { resource } = entry
  const result = transferBytes(host, write, resource, bytes)
  const ownPipeEnd = resource.kind === NodeKinds.PIPE && resource.kernelHandle === undefined
  if (result === -EBADF && ownPipeEnd && descriptorKernelFd(entry) !== undefined)
    throw new DescriptorSlotChanged()
  return result
}

/** Move `bytes` to or from `resource`. Returns the byte count or a negative WASI errno. */
function transferBytes(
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
function transferFileBytes(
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
