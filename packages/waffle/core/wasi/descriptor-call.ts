import { EBADF, ENOTCAPABLE } from "../control/errno.js"
import type { Descriptor, DescriptorTable } from "../descriptors.js"
import { DescriptorSlotChanged } from "../relay/endpoint.js"

/** Retry only refused selections. Once admitted, even a blocked call keeps its description. */
export function withDescriptor<T>(
  table: DescriptorTable,
  fd: number,
  right: bigint,
  run: (entry: Descriptor) => T,
  anyOf = false,
): T | number {
  let stale: Descriptor | undefined
  for (;;) {
    const entry = table.get(fd)
    if (!entry || entry === stale) return EBADF
    const held = entry.rightsBase & right
    if (anyOf ? held === 0n : held !== right) return ENOTCAPABLE
    try {
      return table.withGrantRights([{ entry, right, anyOf }], () => run(entry))
    } catch (error) {
      if (!(error instanceof DescriptorSlotChanged)) throw error
      stale = entry
    }
  }
}
