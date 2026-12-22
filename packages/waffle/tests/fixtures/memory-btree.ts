import { CowBTree } from "../../vfs/diskfs/btree.js"
import { crc32 } from "../../vfs/diskfs/crc32.js"
import { Errno, VfsErrnoError } from "../../vfs/errno.js"
import { BLOCK_SIZE } from "../../vfs/types.js"

/** A B+tree whose pages live in a map, numbered from block 1. */
export function makeMemoryBTree(validateKey?: (key: Uint8Array) => void): CowBTree {
  const pages = new Map<bigint, Uint8Array>()
  let nextPbn = 1n
  let nextInc = 1n
  return new CowBTree(
    {
      readNode: async (ref) => {
        const page = pages.get(ref.pbn)
        if (!page) throw new VfsErrnoError(Errno.EIO, "missing page")
        return page
      },
      allocateAndWriteNode: (bytes, incarnation, precomputedCrc) => {
        const pbn = nextPbn++
        pages.set(pbn, new Uint8Array(bytes))
        return { pbn, incarnation, crc: precomputedCrc ?? crc32(bytes, 0, BLOCK_SIZE - 4) }
      },
      nextIncarnation: () => nextInc++,
    },
    validateKey ? { validateKey } : {},
  )
}
