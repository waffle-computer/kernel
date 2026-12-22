import type { KeptDescription } from "../../../core/descriptor-adopt.js"
import { descriptorSlotDescId, type DescriptorTable } from "../../../core/descriptors.js"
import { NodeKinds } from "../../../core/node-kinds.js"
import { allocateSharedControl } from "../../../memory/allocator.js"
import { arrayAppend, SetConstructor, setAdd, setHas } from "../../../proc/intrinsics.js"

/**
 * The cells and flags of the terminals and devices `descriptors` maps, once per open description.
 * The process keeps them through a sleep, and its next image adopts the same slots with them.
 */
export function keepDescriptions(descriptors: DescriptorTable): KeptDescription[] {
  const kept: KeptDescription[] = []
  const seen = new SetConstructor<number>()
  const entries = descriptors.snapshotAll()
  for (let index = 0; index < entries.length; index++) {
    const { descriptor } = entries[index]!
    const { resource } = descriptor
    if (resource.kind !== NodeKinds.TERMINAL && resource.kind !== NodeKinds.DEVICE) continue
    const id = descriptorSlotDescId(descriptor)
    if (id === undefined || setHas(seen, id)) continue
    setAdd(seen, id)
    const endpoint = resource.kernelEndpoint
    const cell = endpoint?.ttyFlags ?? endpoint?.shareCursor?.(allocateSharedControl)
    arrayAppend(kept, { id, ...(cell ? { cell } : {}), fdflags: resource.fdflags ?? 0 })
  }
  return kept
}
