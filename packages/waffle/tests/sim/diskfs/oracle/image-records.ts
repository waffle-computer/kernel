import {
  decodeDirEntry,
  decodeExtentState,
  decodeFileBlock,
  decodeFreeIntervalCount,
  decodeInode,
  decodeOrphan,
  decodeReceipt,
  decodeStage,
  type DirEntryRecord,
  type DiskInode,
  type ExtentStateRecord,
  type ReceiptRecord,
  type StageRecord,
} from "../../../../vfs/diskfs/codec.js"
import {
  KeyTag,
  decodeDirEntryName,
  decodeFileBlockPage,
  decodeReverseLinkKey,
  decodeU64Key,
} from "../../../../vfs/diskfs/keys.js"
import { bytesToKey } from "../../../../vfs/bytes.js"
import { reasonOf, type Finding, type RootWalk, type TreeName } from "./image-walk.js"
import { DiskProperty } from "./properties.js"

/** Keys of the names and of the blocks of a file start with its inode number. */
const OWNER_OFFSET = 1
const RECEIPT_NAME_OFFSET = 5

export interface NameRecord extends DirEntryRecord {
  readonly parent: bigint
  readonly name: string
}

export interface BlockRecord {
  readonly page: number
  readonly pbn: bigint
}

export interface FreeRun {
  readonly start: bigint
  readonly count: bigint
}

/** The records of one root by what they are about. Damaged trees leave their part empty. */
export interface ImageRecords {
  readonly inodes: ReadonlyMap<bigint, DiskInode>
  readonly names: readonly NameRecord[]
  /** Reverse links, each spelled like the name it must mirror by `linkKey`. */
  readonly links: ReadonlySet<string>
  readonly blocks: ReadonlyMap<bigint, readonly BlockRecord[]>
  readonly orphans: ReadonlySet<bigint>
  readonly stages: readonly StageRecord[]
  readonly receipts: ReadonlyMap<string, ReceiptRecord>
  readonly extents: readonly ExtentStateRecord[]
  readonly free: readonly FreeRun[]
  readonly spare: readonly FreeRun[]
  readonly findings: readonly Finding[]
}

export function linkKey(parent: bigint, name: string, ino: bigint): string {
  return `${parent}/${name}/${ino}`
}

function ownerOf(key: Uint8Array): bigint {
  return new DataView(key.buffer, key.byteOffset).getBigUint64(OWNER_OFFSET, false)
}

export function decodeRecords(walk: RootWalk): ImageRecords {
  const findings: Finding[] = []
  const inodes = new Map<bigint, DiskInode>()
  const names: NameRecord[] = []
  const links = new Set<string>()
  const blocks = new Map<bigint, BlockRecord[]>()
  const orphans = new Set<bigint>()
  const stages: StageRecord[] = []
  const receipts = new Map<string, ReceiptRecord>()
  const extents: ExtentStateRecord[] = []
  const free: FreeRun[] = []
  const spare: FreeRun[] = []

  const decode = (
    tree: TreeName,
    tag: number,
    read: (key: Uint8Array, value: Uint8Array) => void,
  ): void => {
    for (const { key, value } of walk.trees.get(tree) ?? []) {
      try {
        if (key[0] !== tag) throw new Error(`a record of another tree, tag ${key[0]}`)
        read(key, value)
      } catch (error) {
        findings.push({ property: DiskProperty.RECORDS, detail: `${tree}: ${reasonOf(error)}` })
      }
    }
  }
  const run = (key: Uint8Array, value: Uint8Array, tag: number): FreeRun => ({
    start: decodeU64Key(key, tag),
    count: decodeFreeIntervalCount(value),
  })

  decode("inodes", KeyTag.INODE, (key, value) => {
    const inode = decodeInode(value)
    const ino = decodeU64Key(key, KeyTag.INODE)
    if (inode.ino !== ino) throw new Error(`inode ${inode.ino} is stored as ${ino}`)
    if (ino >= walk.record.nextIno) throw new Error(`inode ${ino} was never handed out`)
    inodes.set(ino, inode)
  })
  decode("dirEntries", KeyTag.DIR_ENTRY, (key, value) => {
    const name = bytesToKey(decodeDirEntryName(key))
    names.push({ ...decodeDirEntry(value), parent: ownerOf(key), name })
  })
  decode("reverseLinks", KeyTag.REVERSE_LINK, (key) => {
    const { parentIno, name } = decodeReverseLinkKey(key)
    links.add(linkKey(parentIno, bytesToKey(name), ownerOf(key)))
  })
  decode("fileBlocks", KeyTag.FILE_BLOCK, (key, value) => {
    const block = { page: Number(decodeFileBlockPage(key)), pbn: decodeFileBlock(value).ref.pbn }
    const known = blocks.get(ownerOf(key))
    if (known) known.push(block)
    else blocks.set(ownerOf(key), [block])
  })
  decode("openOrphans", KeyTag.ORPHAN, (key, value) => {
    decodeOrphan(value)
    orphans.add(decodeU64Key(key, KeyTag.ORPHAN))
  })
  decode("stages", KeyTag.STAGE, (_key, value) => stages.push(decodeStage(value)))
  decode("receipts", KeyTag.RECEIPT, (key, value) => {
    const opId = new TextDecoder().decode(key.subarray(RECEIPT_NAME_OFFSET))
    receipts.set(opId, decodeReceipt(value))
  })
  decode("extents", KeyTag.EXTENT, (_key, value) => extents.push(decodeExtentState(value)))
  decode("freeIntervals", KeyTag.FREE_INTERVAL, (key, value) =>
    free.push(run(key, value, KeyTag.FREE_INTERVAL)),
  )
  decode("reservedIntervals", KeyTag.RESERVED_INTERVAL, (key, value) =>
    spare.push(run(key, value, KeyTag.RESERVED_INTERVAL)),
  )
  return {
    inodes,
    names,
    links,
    blocks,
    orphans,
    stages,
    receipts,
    extents,
    free,
    spare,
    findings,
  }
}
