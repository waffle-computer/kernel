import { EBADF, ESTALE } from "../control/errno.js"
import { leftHandler } from "../control/handler-error.js"
import { descriptorHandle } from "../descriptor-binding.js"
import type { Descriptor, DescriptorTable } from "../descriptors.js"
import type { HoldWhile, Stream } from "./stream.js"
import { FilesystemError, type FileHandle, type FileSystem } from "../filesystem.js"
import { DescriptorSlotChanged } from "../relay/endpoint.js"

// A pipe end or a terminal endpoint of this image moves bytes without the kernel knowing that a call
// uses its slot. When another thread replaces the descriptor, the kernel drops the stream's
// reference, and the stream answers `EBADF` from then on. Linux holds a file for the whole call. So a
// call that has to wait asks the kernel to hold the slot, and one that moved nothing before that
// looks the descriptor up again, as if it had started after the replacement.

/** Whether another thread can end `stream` under a running call. */
export function mayBeReplaced(
  caller: { readonly threaded?: boolean | undefined },
  table: DescriptorTable,
  stream: Stream,
): boolean {
  // A fork child runs on its parent's table while the parent waits.
  return (
    caller.threaded === true &&
    stream.endsWithSlot === true &&
    stream.kernelHandle === undefined &&
    !table.inForkChild
  )
}

/** Have the kernel keep `entry`'s stream open while `wait` runs. It costs one kernel request. */
export function slotHold(
  fs: FileSystem,
  table: DescriptorTable,
  entry: Descriptor,
  right: bigint,
): HoldWhile {
  return (wait) => {
    const handle = descriptorHandle(entry)
    if (handle === undefined) return wait()
    return table.withSlotHeld(entry, right, () => {
      holdDescriptor(fs, handle)
      return wait()
    })
  }
}

/**
 * Send a call whose stream was replaced before it moved any byte back to its descriptor. Without
 * threads a signal handler can do that, and then `SA_RESTART` starts the call again.
 */
export function orReplaced(entry: Descriptor, result: number): number {
  if (result === -EBADF && descriptorHandle(entry) !== undefined) throw new DescriptorSlotChanged()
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
