/** The kernel's anonymous files have names for /proc, outside the tree of directories. */
import {
  MAX_MEMORY_OBJECTS,
  MEMORY_OBJECT_BASE,
  MEMORY_MAP_BASE,
  MemoryObject,
  MemoryObjectKind,
} from "../../../../packages/waffle/kernel/core/regions.ts"
import {
  DentryField,
  Head,
  InodeField,
  type Layout,
  MAX_VOLUMES,
  ModeFlag,
  OverflowField,
} from "../../../../packages/waffle/kernel/core-ts/files/src/shared/layout.ts"

interface Tables {
  readonly memory: SharedArrayBuffer
  readonly at: Layout
  readonly w: Int32Array
}

/** Returns how many name slots to charge to tmpfs. A store on its own has no kernel tables. */
export function memoryFileNames(
  { memory, at, w }: Tables,
  slots: Set<number>,
  say: (why: string) => void,
): number {
  if (at.base < MEMORY_MAP_BASE) return 0
  const kernel = new Int32Array(memory, 0, at.base)
  const before = slots.size
  const files = new Set<number>()
  for (let id = 0; id < MAX_MEMORY_OBJECTS; id++) {
    const row = MEMORY_OBJECT_BASE + id * MemoryObject.WORDS
    if (kernel[row + MemoryObject.Kind] !== MemoryObjectKind.File) continue
    const file = kernel[row + MemoryObject.File]!
    const inode = at.inode + file * InodeField.WORDS
    if (file <= 0 || file >= w[Head.INODE_HIGH]! || files.has(file))
      say(`memory object ${id} has invalid or repeated inode ${file}`)
    files.add(file)
    if (!(w[inode + InodeField.MODE]! & ModeFlag.MEMORY_OBJECT))
      say(`memory object ${id} has unmarked inode ${file}`)
    let next = kernel[row + MemoryObject.Name]!
    if ((next !== 0) !== (w[inode + InodeField.VOLUME] === MAX_VOLUMES))
      say(`memory object ${id} has the wrong kind of name`)
    while (next !== 0) {
      if (next < 0 || next >= w[Head.DENTRY_HIGH]! || slots.has(next)) {
        say(`memory object ${id} has invalid or repeated name slot ${next}`)
        break
      }
      slots.add(next)
      next = w[at.dentry + next * DentryField.WORDS + OverflowField.NEXT]!
    }
  }
  for (let file = 1; file < w[Head.INODE_HIGH]!; file++) {
    const inode = at.inode + file * InodeField.WORDS
    if (w[inode + InodeField.MODE] && w[inode + InodeField.VOLUME] === MAX_VOLUMES && !files.has(file))
      say(`anonymous inode ${file} has no memory object`)
  }
  return slots.size - before
}
