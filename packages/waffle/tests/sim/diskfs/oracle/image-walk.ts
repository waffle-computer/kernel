import { CowBTree, type BTreeStorage } from "../../../../vfs/diskfs/btree.js"
import { decodeFileBlock, verifyDataBlock } from "../../../../vfs/diskfs/codec.js"
import type { FaultingMemoryDisk } from "../../../../vfs/diskfs/disk.js"
import {
  copyBytes,
  isAllZeroBytes,
  selectSuperblock,
  unpackPbn,
  type PhysicalRef,
  type SuperblockEnvelope,
} from "../../../../vfs/diskfs/format.js"
import { ALL_TREE_KEYS } from "../../../../vfs/diskfs/gc.js"
import { validateDiskfsKey } from "../../../../vfs/diskfs/keys.js"
import {
  decodeRootRecord,
  type DiskfsRoots,
  type RootRecord,
} from "../../../../vfs/diskfs/root-record.js"
import { BLOCK_SIZE } from "../../../../vfs/types.js"
import { DiskProperty } from "./properties.js"

export type TreeName = keyof DiskfsRoots

export interface TreeRecord {
  readonly key: Uint8Array
  readonly value: Uint8Array
}

/** Something wrong with an image, before a phase is known. */
export interface Finding {
  readonly property: DiskProperty
  readonly detail: string
}

/** Everything one root leads to, read without the volume's own caches or recovery. */
export interface RootWalk {
  readonly superblock: SuperblockEnvelope
  readonly record: RootRecord
  readonly trees: ReadonlyMap<TreeName, readonly TreeRecord[]>
  /** What each reached block is used for. */
  readonly uses: ReadonlyMap<bigint, string>
  readonly data: ReadonlyMap<bigint, Uint8Array>
  readonly findings: readonly Finding[]
}

export interface ImageSlots {
  /** Whether anything was ever written to either slot. */
  readonly formatted: boolean
  readonly newest?: SuperblockEnvelope
  readonly fallback?: SuperblockEnvelope
  readonly findings: readonly Finding[]
}

export function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Choose the root as a mount does. A torn slot is no finding while the other one is whole. */
export async function readSlots(image: FaultingMemoryDisk): Promise<ImageSlots> {
  const slots = [new Uint8Array(BLOCK_SIZE), new Uint8Array(BLOCK_SIZE)] as const
  await image.readMeta(0, slots[0])
  await image.readMeta(1, slots[1])
  if (slots.every(isAllZeroBytes)) return { formatted: false, findings: [] }
  try {
    const { envelope, fallbackEnvelope } = selectSuperblock(slots[0], slots[1])
    return { formatted: true, newest: envelope, fallback: fallbackEnvelope, findings: [] }
  } catch (error) {
    const findings = [{ property: DiskProperty.SLOTS, detail: reasonOf(error) }]
    return { formatted: true, findings }
  }
}

/** Follow one superblock to every block below it. Undefined when its root record is unreadable. */
export async function walkRoot(
  image: FaultingMemoryDisk,
  superblock: SuperblockEnvelope,
): Promise<RootWalk | Finding> {
  try {
    const page = await readBlock(image, superblock.rootRef.pbn)
    const record = decodeRootRecord(page, superblock.rootRef)
    return await new RootWalker(image, superblock, record).walk()
  } catch (error) {
    return { property: DiskProperty.ROOT_RECORD, detail: reasonOf(error) }
  }
}

export function isWalk(result: RootWalk | Finding): result is RootWalk {
  return "record" in result
}

async function readBlock(image: FaultingMemoryDisk, pbn: bigint): Promise<Uint8Array> {
  const bytes = new Uint8Array(BLOCK_SIZE)
  await image.read(unpackPbn(pbn), bytes)
  return bytes
}

/** A walk never writes, so the parts of a tree's storage that do are unreachable. */
function readOnlyStorage(image: FaultingMemoryDisk): BTreeStorage {
  const refuse = (): never => {
    throw new Error("An inspection does not write")
  }
  return {
    readNode: (ref) => readBlock(image, ref.pbn),
    allocateAndWriteNode: refuse,
    nextIncarnation: refuse,
  }
}

class RootWalker {
  private readonly uses = new Map<bigint, string>()
  private readonly data = new Map<bigint, Uint8Array>()
  private readonly findings: Finding[] = []
  private readonly btree: CowBTree

  constructor(
    private readonly image: FaultingMemoryDisk,
    private readonly superblock: SuperblockEnvelope,
    private readonly record: RootRecord,
  ) {
    this.btree = new CowBTree(readOnlyStorage(image), { validateKey: validateDiskfsKey })
  }

  async walk(): Promise<RootWalk> {
    const { superblock, record, uses, data, findings } = this
    this.use(superblock.rootRef, "the root record")
    const trees = new Map<TreeName, readonly TreeRecord[]>()
    for (const name of ALL_TREE_KEYS) {
      const records = await this.walkTree(name)
      if (records) trees.set(name, records)
    }
    for (const { value } of trees.get("fileBlocks") ?? []) await this.readData(value)
    return { superblock, record, trees, uses, data, findings }
  }

  /** Undefined for a damaged tree, whose records would only cause more findings. */
  private async walkTree(name: TreeName): Promise<readonly TreeRecord[] | undefined> {
    const records: TreeRecord[] = []
    try {
      await this.btree.visitAllNodes(this.record.roots[name], (ref, entries) => {
        this.use(ref, `a page of ${name}`)
        for (const { key, value } of entries ?? []) {
          records.push({ key: copyBytes(key), value: copyBytes(value) })
        }
      })
      return records
    } catch (error) {
      this.find(DiskProperty.TREE_PAGES, `${name}: ${reasonOf(error)}`)
      return undefined
    }
  }

  private async readData(value: Uint8Array): Promise<void> {
    let ref: PhysicalRef
    try {
      ref = decodeFileBlock(value).ref
    } catch (error) {
      this.find(DiskProperty.RECORDS, `fileBlocks: ${reasonOf(error)}`)
      return
    }
    this.use(ref, "file data")
    try {
      const bytes = await readBlock(this.image, ref.pbn)
      verifyDataBlock(bytes, ref)
      this.data.set(ref.pbn, bytes)
    } catch (error) {
      this.find(DiskProperty.DATA_BLOCKS, `block ${ref.pbn}: ${reasonOf(error)}`)
    }
  }

  private use(ref: PhysicalRef, what: string): void {
    const other = this.uses.get(ref.pbn)
    if (other !== undefined) {
      this.find(DiskProperty.SHARED_BLOCK, `block ${ref.pbn} is ${other} and also ${what}`)
    }
    this.uses.set(ref.pbn, what)
    if (ref.pbn >= this.record.highWaterMark) {
      this.find(DiskProperty.ACCOUNTING, `block ${ref.pbn} lies past the last extent`)
    }
  }

  private find(property: DiskProperty, detail: string): void {
    this.findings.push({ property, detail })
  }
}
