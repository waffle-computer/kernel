import { CowBTree } from "../../../../vfs/diskfs/btree.js"
import { decodeInode, encodeInode, type DiskInode } from "../../../../vfs/diskfs/codec.js"
import { crc32 } from "../../../../vfs/diskfs/crc32.js"
import type { FaultingMemoryDisk } from "../../../../vfs/diskfs/disk.js"
import {
  decodeSuperblockSlot,
  encodeSuperblockSlot,
  unpackPbn,
  type PhysicalRef,
  type SuperblockEnvelope,
} from "../../../../vfs/diskfs/format.js"
import { KeyTag, encodeU64Key } from "../../../../vfs/diskfs/keys.js"
import {
  encodeRootRecordWithCrc,
  type DiskfsRoots,
  type RootRecord,
} from "../../../../vfs/diskfs/root-record.js"
import { BLOCK_SIZE } from "../../../../vfs/types.js"
import { decodeRecords } from "./image-records.js"
import { isWalk, readSlots, walkRoot } from "./image-walk.js"

type RecordFields = Pick<RootRecord, "mutationSeq" | "allocatedBlocks" | "nextIno">

/**
 * Edits the newest root of an image and seals it again with right checksums. Tests use it to
 * plant what a faulty volume could have written, so that only the one rule can notice.
 */
export class ImageEditor {
  readonly btree: CowBTree
  readonly roots: DiskfsRoots

  private constructor(
    private readonly image: FaultingMemoryDisk,
    readonly superblock: SuperblockEnvelope,
    readonly record: RootRecord,
    private readonly unusedBlocks: bigint[],
  ) {
    this.roots = { ...record.roots }
    this.btree = new CowBTree({
      readNode: (ref) => this.read(ref.pbn),
      allocateAndWriteNode: (bytes, incarnation, crc) => this.place(bytes, incarnation, crc!),
      canUpdateNodeInPlace: () => true,
      updateNodeInPlace: (pbn, bytes, incarnation, crc) => {
        this.image.overwriteDurableBlock(unpackPbn(pbn), bytes)
        return { pbn, incarnation, crc }
      },
      nextIncarnation: () => this.superblock.rootRef.incarnation,
    })
  }

  static async open(image: FaultingMemoryDisk): Promise<ImageEditor> {
    const { newest } = await readSlots(image)
    const walk = newest && (await walkRoot(image, newest))
    if (!walk || !isWalk(walk)) throw new Error("The image has no root to edit")
    const { free, spare } = decodeRecords(walk)
    const listed = new Set<bigint>()
    for (const { start, count } of free.concat(spare)) {
      for (let pbn = start; pbn < start + count; pbn++) listed.add(pbn)
    }
    const unused: bigint[] = []
    for (let pbn = 0n; pbn < walk.record.allocatedBlocks; pbn++) {
      if (!walk.uses.has(pbn) && !listed.has(pbn)) unused.push(pbn)
    }
    return new ImageEditor(image, walk.superblock, walk.record, unused)
  }

  async inode(ino: bigint): Promise<DiskInode> {
    const value = await this.btree.get(this.roots.inodes, encodeU64Key(KeyTag.INODE, ino))
    if (!value) throw new Error(`No inode ${ino}`)
    return decodeInode(value)
  }

  async editInode(ino: bigint, edit: (inode: DiskInode) => void): Promise<void> {
    const key = encodeU64Key(KeyTag.INODE, ino)
    const inode = await this.inode(ino)
    edit(inode)
    this.roots.inodes = await this.btree.put(this.roots.inodes, key, encodeInode(inode))
  }

  read(pbn: bigint): Promise<Uint8Array> {
    const bytes = new Uint8Array(BLOCK_SIZE)
    return this.image.read(unpackPbn(pbn), bytes).then(() => bytes)
  }

  overwriteData(pbn: bigint, bytes: Uint8Array): PhysicalRef {
    this.image.overwriteDurableBlock(unpackPbn(pbn), bytes)
    const { incarnation } = this.superblock.rootRef
    return { pbn, incarnation, crc: crc32(bytes, 0, BLOCK_SIZE) }
  }

  /** Write the edited root over the newest one. */
  async seal(
    fields: Partial<RecordFields> = {},
    superblock: Partial<Pick<SuperblockEnvelope, "commitSequence">> = {},
  ): Promise<void> {
    const { rootRef } = this.superblock
    const { page, crc } = encodeRootRecordWithCrc({ ...this.record, ...fields, roots: this.roots })
    this.image.overwriteDurableBlock(unpackPbn(rootRef.pbn), page)
    const slot = await newestSlot(this.image)
    const sealed = { ...this.superblock, ...superblock, rootRef: { ...rootRef, crc } }
    this.image.overwriteDurableMeta(slot, encodeSuperblockSlot(sealed))
  }

  private place(bytes: Uint8Array, incarnation: bigint, crc: number): PhysicalRef {
    const pbn = this.unusedBlocks.shift()
    if (pbn === undefined) throw new Error("The image has no unused block for a new page")
    this.image.overwriteDurableBlock(unpackPbn(pbn), bytes)
    return { pbn, incarnation, crc }
  }
}

/** The slot a mount would use. */
export async function newestSlot(image: FaultingMemoryDisk): Promise<0 | 1> {
  const sequences: bigint[] = []
  for (const slot of [0, 1] as const) {
    const bytes = new Uint8Array(BLOCK_SIZE)
    await image.readMeta(slot, bytes)
    sequences.push(decodeSuperblockSlot(bytes)?.commitSequence ?? 0n)
  }
  return sequences[0]! > sequences[1]! ? 0 : 1
}

export async function pbnsOf(
  image: FaultingMemoryDisk,
  tree: keyof DiskfsRoots,
): Promise<readonly bigint[]> {
  const { newest } = await readSlots(image)
  const walk = newest && (await walkRoot(image, newest))
  if (!walk || !isWalk(walk)) return []
  const label = `a page of ${tree}`
  return Array.from(walk.uses).flatMap(([pbn, use]) => (use === label ? [pbn] : []))
}
