import { isInstance } from "../../proc/intrinsics/core.js"
import { EBADF, ENOTCAPABLE } from "../control/errno.js"
import { leftHandler } from "../control/handler-error.js"
import {
  MAX_REPLACEMENTS_FOLLOWED,
  type Descriptor,
  type DescriptorTable,
  type Resource,
} from "../descriptors.js"
import { NodeKinds } from "../node-kinds.js"
import { DescriptorSlotChanged } from "../relay/endpoint.js"
import { RIGHT_FD_FILESTAT_GET } from "../rights.js"

/** A resource that opened its inode or endpoint: anything but a path-only descriptor. */
export type OpenedResource = Exclude<Resource, { readonly kind: typeof NodeKinds.PATH }>

/** A descriptor whose resource opened its inode or endpoint. */
export type OpenedDescriptor = Descriptor & { readonly resource: OpenedResource }

export function isOpenedDescriptor(entry: Descriptor): entry is OpenedDescriptor {
  return entry.resource.kind !== NodeKinds.PATH
}

/** The opened descriptor at `fd`: none when nothing is open there or the descriptor is path-only. */
export function openedDescriptor(table: DescriptorTable, fd: number): OpenedDescriptor | undefined {
  const entry = table.get(fd)
  return entry && isOpenedDescriptor(entry) ? entry : undefined
}

/** The one right a path-only descriptor serves beyond the rightless `fdstat`: `fstat`. */
const PATH_ONLY_RIGHTS = RIGHT_FD_FILESTAT_GET

/**
 * As Linux's `fdget` hides an `O_PATH` file, a path-only descriptor is `EBADF` to an operation
 * needing any other right, before its rights are checked.
 */
function refusesPathOnly(entry: Descriptor, right: bigint): boolean {
  return entry.resource.kind === NodeKinds.PATH && (right & ~PATH_ONLY_RIGHTS) !== 0n
}

/** Retry only refused selections. Once admitted, even a blocked call keeps its description. */
export function withDescriptor<T>(
  table: DescriptorTable,
  fd: number,
  right: bigint,
  run: (entry: Descriptor) => T,
  anyOf = false,
): T | number {
  let entry = table.get(fd)
  for (let replaced = 0; replaced < MAX_REPLACEMENTS_FOLLOWED; replaced++) {
    if (!entry) return EBADF
    if (refusesPathOnly(entry, right)) return EBADF
    const held = entry.rightsBase & right
    if (anyOf ? held === 0n : held !== right) return ENOTCAPABLE
    const selected = entry
    try {
      return table.withGrantRights([{ entry: selected, right, anyOf }], () => run(selected))
    } catch (error) {
      // What left a signal handler is never this call's own refusal, whatever its class.
      if (leftHandler(error) || !isInstance(error, DescriptorSlotChanged)) throw error
      entry = table.reselect(fd, selected)
    }
  }
  return EBADF
}
