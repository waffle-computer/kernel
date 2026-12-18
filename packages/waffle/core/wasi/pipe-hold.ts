import { EBADF, ESTALE } from "../control/errno.js"
import { leftHandler } from "../control/handler-error.js"
import { descriptorHandle } from "../descriptor-binding.js"
import type { Descriptor, DescriptorTable, HoldWhile } from "../descriptors.js"
import { FilesystemError, type FileHandle, type FileSystem } from "../filesystem.js"
import { NodeKinds } from "../node-kinds.js"
import { DescriptorSlotChanged } from "../relay/endpoint.js"

interface PipeCall {
  readonly entry: Descriptor
  readonly right: bigint
  readonly table: DescriptorTable
  readonly fs: FileSystem
  /** Whether the program can start threads. Without any, no one replaces a descriptor meanwhile. */
  readonly threaded: boolean
}

/**
 * Run `transfer` on `call.entry`, and keep a pipe end open while it waits, as Linux holds a file for
 * the whole call.
 *
 * A pipe end of this image moves bytes without asking the kernel, so the kernel does not know that a
 * call uses it. When another thread replaces the descriptor, the kernel drops the pipe's reference,
 * and the end answers `EBADF` from then on. So a call that waits for more than a moment asks the
 * kernel to hold the slot. An `EBADF` before that moved nothing, and the caller looks the descriptor
 * up again, as if the call had started after the replacement.
 */
export function withPipeHeld(call: PipeCall, transfer: (held?: HoldWhile) => number): number {
  const { entry, right, table, fs, threaded } = call
  const { resource } = entry
  const ownPipeEnd = resource.kind === NodeKinds.PIPE && resource.kernelHandle === undefined
  const handle = ownPipeEnd ? descriptorHandle(entry) : undefined
  if (handle === undefined) return transfer()
  const hold: HoldWhile = (wait) =>
    table.withSlotHeld(entry, right, () => {
      holdDescriptor(fs, handle)
      return wait()
    })
  // A fork child runs on its parent's table while the parent waits, so it needs no hold either.
  const result = transfer(threaded && !table.inForkChild ? hold : undefined)
  if (result === -EBADF) throw new DescriptorSlotChanged()
  return result
}

function holdDescriptor(fs: FileSystem, handle: FileHandle): void {
  try {
    fs.holdDescriptor?.(handle)
  } catch (error) {
    if (leftHandler(error)) throw error
    const replaced =
      error instanceof FilesystemError && (error.errno === ESTALE || error.errno === EBADF)
    throw replaced ? new DescriptorSlotChanged() : error
  }
}
