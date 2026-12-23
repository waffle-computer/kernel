import { NodeKinds } from "../../../../core/node-kinds.js"
import { digestToHex, type DiskInode } from "../../../../vfs/diskfs/codec.js"
import { BLOCKS_PER_EXTENT } from "../../../../vfs/diskfs/format.js"
import { BLOCK_SIZE } from "../../../../vfs/types.js"
import { linkKey, type BlockRecord, type FreeRun, type ImageRecords } from "./image-records.js"
import type { Finding, RootWalk, TreeName } from "./image-walk.js"
import { joinPath, type InodeStamp, type LogicalTree, type NodeFacts } from "./logical-tree.js"
import { DiskProperty } from "./properties.js"
import { SparseBytes } from "./sparse-bytes.js"

const ROOT_INO = 1n
const SECTORS_PER_BLOCK = BLOCK_SIZE / 512

/** A rule about trees that did not decode would only repeat that finding. */
function whole(walk: RootWalk, records: ImageRecords, ...trees: readonly TreeName[]): boolean {
  if (records.findings.length > 0) return false
  return trees.every((tree) => walk.trees.has(tree))
}

export function checkNames(walk: RootWalk, records: ImageRecords): readonly Finding[] {
  if (!whole(walk, records, "inodes", "dirEntries", "reverseLinks")) return []
  const { inodes, names, links } = records
  const findings: Finding[] = []
  const expected = new Map<bigint, bigint>([[ROOT_INO, 2n]])
  const add = (ino: bigint, count: bigint) => expected.set(ino, (expected.get(ino) ?? 0n) + count)
  const mirrored = new Set<string>()
  for (const { parent, name, targetIno, kind } of names) {
    const key = linkKey(parent, name, targetIno)
    mirrored.add(key)
    const target = inodes.get(targetIno)
    if (target?.kind !== kind || inodes.get(parent)?.kind !== NodeKinds.DIRECTORY) {
      findings.push({ property: DiskProperty.LINKS, detail: `${key}: no such ${kind}` })
    }
    if (!links.has(key)) {
      findings.push({ property: DiskProperty.LINKS, detail: `${key} has no reverse link` })
    }
    add(targetIno, kind === NodeKinds.DIRECTORY ? 2n : 1n)
    if (kind === NodeKinds.DIRECTORY) add(parent, 1n)
  }
  for (const key of links) {
    if (mirrored.has(key)) continue
    findings.push({ property: DiskProperty.LINKS, detail: `${key} is a link without a name` })
  }
  // A detached directory keeps the count it had, so only inodes with a name are counted.
  const named = new Set(names.map(({ targetIno }) => targetIno)).add(ROOT_INO)
  for (const [ino, inode] of inodes) {
    const want = expected.get(ino) ?? 0n
    if (!named.has(ino) || inode.nlink === want) continue
    const detail = `inode ${ino} counts ${inode.nlink} links, not ${want}`
    findings.push({ property: DiskProperty.LINK_COUNTS, detail })
  }
  return findings.concat(findLostInodes(records, named))
}

function findLostInodes(records: ImageRecords, named: ReadonlySet<bigint>): readonly Finding[] {
  const { inodes, orphans, stages } = records
  const staged = new Set(stages.map(({ ino }) => ino))
  const lost = Array.from(inodes.keys()).filter(
    (ino) => !named.has(ino) && !orphans.has(ino) && !staged.has(ino),
  )
  return lost.map((ino) => ({
    property: DiskProperty.LOST_INODES,
    detail: `inode ${ino} has no name and no list names it`,
  }))
}

export function checkFiles(walk: RootWalk, records: ImageRecords): readonly Finding[] {
  if (!whole(walk, records, "inodes", "fileBlocks", "stages")) return []
  const { inodes, blocks, stages } = records
  const findings: Finding[] = []
  const report = (detail: string) => findings.push({ property: DiskProperty.FILE_LAYOUT, detail })
  for (const ino of blocks.keys()) if (!inodes.has(ino)) report(`blocks of missing inode ${ino}`)
  // The bytes at the end of an open stage are only in memory, so its size is not saved.
  const staged = new Set(stages.map(({ ino }) => ino))
  for (const [ino, inode] of inodes) {
    if (staged.has(ino)) continue
    const problem = layoutProblem(inode, blocks.get(ino) ?? [], walk.data)
    if (problem) report(`inode ${ino}: ${problem}`)
  }
  return findings
}

function layoutProblem(
  inode: DiskInode,
  blocks: readonly BlockRecord[],
  data: ReadonlyMap<bigint, Uint8Array>,
): string | undefined {
  const size = Number(inode.size)
  if (blocks.length > 0 && (inode.inlineData || inode.pending)) return "has blocks it cannot use"
  if (inode.pending || inode.kind === NodeKinds.DIRECTORY) return undefined
  if (inode.inlineData && inode.inlineData.byteLength !== size) {
    return `holds ${inode.inlineData.byteLength} bytes in place, not ${size}`
  }
  if (Number(inode.blocks) !== blocks.length * SECTORS_PER_BLOCK) {
    return `counts ${inode.blocks} sectors for ${blocks.length} blocks`
  }
  if (blocks.some(({ page }) => page * BLOCK_SIZE >= size)) return "has a block past its end"
  const last = blocks.find(({ page }) => (page + 1) * BLOCK_SIZE > size)
  const tail = last && data.get(last.pbn)?.subarray(size % BLOCK_SIZE)
  return tail?.some((byte) => byte !== 0) ? "keeps bytes past its end" : undefined
}

export interface SpaceInput {
  readonly walk: RootWalk
  readonly records: ImageRecords
  readonly fallback: RootWalk | undefined
  readonly maxBlocks: bigint | undefined
}

export function checkSpace({ walk, records, fallback, maxBlocks }: SpaceInput): readonly Finding[] {
  if (!whole(walk, records, "extents", "freeIntervals", "reservedIntervals")) return []
  const { extents } = records
  const { allocatedBlocks, highWaterMark } = walk.record
  const findings: Finding[] = []
  const report = (property: DiskProperty, detail: string) => findings.push({ property, detail })
  const spans = new Map(extents.map((extent) => [BigInt(extent.extentId), extent.allocatedBlocks]))
  const listed = Array.from(spans.values()).reduce((sum, count) => sum + count, 0)
  if (BigInt(listed) !== allocatedBlocks) {
    report(DiskProperty.ACCOUNTING, `extents list ${listed} blocks, the root ${allocatedBlocks}`)
  }
  if (walk.superblock.highWaterMark !== highWaterMark) {
    report(DiskProperty.ACCOUNTING, "slot and root record disagree about the last extent")
  }
  if (maxBlocks !== undefined && allocatedBlocks > maxBlocks) {
    report(DiskProperty.BLOCK_LIMIT, `${allocatedBlocks} blocks with a limit of ${maxBlocks}`)
  }
  const perExtent = BigInt(BLOCKS_PER_EXTENT)
  const outside = (pbn: bigint) => Number(pbn % perExtent) >= (spans.get(pbn / perExtent) ?? 0)
  for (const [pbn, use] of walk.uses) {
    if (outside(pbn)) report(DiskProperty.ACCOUNTING, `block ${pbn} (${use}) is in no extent`)
  }
  const seen = new Set<bigint>()
  const checkRun = ({ start, count }: FreeRun, list: string) => {
    for (let pbn = start; pbn < start + count; pbn++) {
      const use = walk.uses.get(pbn) ?? fallback?.uses.get(pbn)
      if (use) report(DiskProperty.LIVE_BLOCK_FREE, `block ${pbn} is ${use} and also ${list}`)
      if (outside(pbn) || seen.has(pbn)) {
        report(DiskProperty.ACCOUNTING, `block ${pbn} is ${list} twice or in no extent`)
      }
      seen.add(pbn)
    }
  }
  for (const run of records.free) checkRun(run, "free")
  for (const run of records.spare) checkRun(run, "spare")
  return findings
}

/** The names and bytes a mount would show. Undefined when anything they need is damaged. */
export function readTree(walk: RootWalk, records: ImageRecords): LogicalTree | undefined {
  if (!whole(walk, records, "inodes", "dirEntries", "fileBlocks")) return undefined
  if (walk.findings.some(({ property }) => property === DiskProperty.DATA_BLOCKS)) return undefined
  const { inodes, names, blocks } = records
  if (!inodes.has(ROOT_INO)) return undefined
  const children = Map.groupBy(names, ({ parent }) => parent)
  const known = new Map<bigint, NodeFacts>()
  const factsOf = (ino: bigint): NodeFacts | undefined => {
    const inode = inodes.get(ino)
    const facts =
      known.get(ino) ??
      (inode && {
        ...describe(inode, blocks.get(ino) ?? [], walk.data),
        nameVersions: versionsOf(children.get(ino) ?? []),
      })
    if (facts) known.set(ino, facts)
    return facts
  }
  const tree = new Map<string, NodeFacts>()
  const queue = [{ path: "", ino: ROOT_INO }]
  // A tree has no more names than records, which also ends a walk around a directory loop.
  for (const { path, ino } of queue) {
    const facts = factsOf(ino)
    if (!facts || queue.length > names.length + 1) continue
    tree.set(path, facts)
    for (const { name, targetIno } of children.get(ino) ?? []) {
      queue.push({ path: joinPath(path, name), ino: targetIno })
    }
  }
  return tree
}

/** Version numbers as `versionIn` answers them for the tokens of a volume. */
const hex = (value: bigint): string => value.toString(16)

function versionsOf(names: ImageRecords["names"]): ReadonlyMap<string, string> {
  return new Map(
    names.map(({ parent, name, entryVersion }) => [name, `${hex(parent)}:${hex(entryVersion)}`]),
  )
}

function stampOf(inode: DiskInode): InodeStamp {
  const { ctimeNs, blocks, dirRevision, inodeSealed, treeSealed } = inode
  return {
    ctimeNs,
    blocks,
    dirRevision,
    inodeSealed,
    treeSealed,
    fileIdentity: `${hex(inode.ino)}:${hex(inode.generation)}`,
    contentVersion: `c:${hex(inode.contentVersion)}`,
    metadataVersion: `m:${hex(inode.metadataVersion)}`,
  }
}

function describe(
  inode: DiskInode,
  blocks: readonly BlockRecord[],
  data: ReadonlyMap<bigint, Uint8Array>,
): NodeFacts {
  const { kind, ino, mode, uid, gid, atimeNs, mtimeNs, inlineData } = inode
  const size = Number(inode.size)
  const hasContent = !inode.pending && (kind === NodeKinds.FILE || kind === NodeKinds.SYMLINK)
  const pages = new Map<number, Uint8Array>()
  for (const { page, pbn } of blocks) {
    const bytes = data.get(pbn)
    if (bytes) pages.set(page, bytes)
  }
  const paged = inlineData ? SparseBytes.of(inlineData) : new SparseBytes(size, pages)
  return {
    kind,
    ino,
    mode,
    uid,
    gid,
    size,
    atimeNs,
    mtimeNs,
    nlink: Number(inode.nlink),
    sealed: inode.inodeSealed || inode.treeSealed,
    pending: inode.pending && inode.verifiedDigest && digestToHex(inode.verifiedDigest),
    content: hasContent ? paged : undefined,
    stamp: stampOf(inode),
  }
}
