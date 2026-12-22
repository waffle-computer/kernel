import { crc32 } from "../../vfs/diskfs/crc32.js"
import type { PhysicalRef } from "../../vfs/diskfs/format.js"
import { BLOCK_SIZE } from "../../vfs/types.js"

const NODE_MAGIC = 0x54504257
export const NODE_HEADER_BYTES = 24
export const NODE_CRC_OFFSET = BLOCK_SIZE - 4
export const KIND_LEAF = 1
export const KIND_INTERNAL = 2
export const REF_ENCODED_BYTES = 20

function sealPageCrc(page: Uint8Array): number {
  const checksum = crc32(page, 0, NODE_CRC_OFFSET)
  const view = new DataView(page.buffer, page.byteOffset, page.byteLength)
  view.setUint32(NODE_CRC_OFFSET, checksum, true)
  return checksum
}

/** A B+tree page with whatever header and body the test gives it, under a valid checksum. */
export function makeRawPage(options: {
  readonly magic?: number
  readonly kind: number
  readonly level?: number
  readonly count: number
  readonly incarnation: bigint
  readonly usedEnd: number
  readonly writeBody?: (page: Uint8Array, view: DataView) => void
}): { readonly page: Uint8Array; readonly crc: number } {
  const page = new Uint8Array(BLOCK_SIZE)
  const view = new DataView(page.buffer)
  view.setUint32(0, options.magic ?? NODE_MAGIC, true)
  page[4] = options.kind
  page[5] = options.level ?? 0
  view.setUint16(6, options.count, true)
  view.setBigUint64(8, options.incarnation, true)
  view.setUint32(16, options.usedEnd, true)
  options.writeBody?.(page, view)
  return { page, crc: sealPageCrc(page) }
}

/** An internal page over `children`, in the shape the tree itself could not have built. */
export function makeInternalPage(children: readonly PhysicalRef[], incarnation: bigint) {
  return makeRawPage({
    kind: KIND_INTERNAL,
    level: 1,
    count: children.length,
    incarnation,
    usedEnd: NODE_HEADER_BYTES + children.length * (2 + REF_ENCODED_BYTES),
    writeBody(_page, view) {
      let at = NODE_HEADER_BYTES
      for (const { pbn, incarnation: child, crc } of children) {
        // An empty separator key: a walk over the whole tree never compares them.
        view.setUint16(at, 0, true)
        view.setBigUint64(at + 2, pbn, true)
        view.setBigUint64(at + 10, child, true)
        view.setUint32(at + 18, crc, true)
        at += 2 + REF_ENCODED_BYTES
      }
    },
  })
}
