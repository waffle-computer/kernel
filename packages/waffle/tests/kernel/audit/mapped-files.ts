/** A mapped file stays open without a descriptor, once for all of its parts. A refused part still counts. One that leaves does not. */
import {
  MAX_MEMORY_OBJECTS,
  MEMORY_MAP_BASE,
  MEMORY_OBJECT_BASE,
  MemoryObject,
  MemoryObjectKind,
  MemoryPart,
} from "../../../kernel/tables/regions.ts"
import type { Tables } from "./tables.ts"

/** The inodes that mappings hold open. A store on its own has no kernel tables. */
export function mappedInodes({ memory, at }: Tables): readonly number[] {
  if (at.base < MEMORY_MAP_BASE) return []
  const kernel = new Int32Array(memory, 0, at.base)
  const rowOf = (id: number): number => MEMORY_OBJECT_BASE + (id - 1) * MemoryObject.WORDS
  const files = new Set<number>()
  for (let id = 1; id <= MAX_MEMORY_OBJECTS; id++) {
    const row = rowOf(id)
    const file = kernel[row + MemoryPart.OfFile]!
    if (kernel[row + MemoryPart.Kind] === MemoryObjectKind.Part && file !== 0) files.add(file)
  }
  return Array.from(files, (file) => kernel[rowOf(file) + MemoryObject.File]!)
}
