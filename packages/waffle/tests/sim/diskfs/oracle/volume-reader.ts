import { NodeKinds } from "../../../../core/node-kinds.js"
import { bytesToKey } from "../../../../vfs/bytes.js"
import type { DiskfsDriver } from "../../../../vfs/diskfs/engine.js"
import { BLOCK_SIZE, ROOT_CALLER, type InodeRecord } from "../../../../vfs/types.js"
import { joinPath, type LogicalTree, type NodeFacts } from "./logical-tree.js"
import { readEntries } from "./recorded-volume.js"
import { SparseBytes } from "./sparse-bytes.js"

/** Files up to this size are read whole. */
const WHOLE_FILE_BYTES = 4 * 1024 * 1024
const READ_BYTES = 16 * BLOCK_SIZE

/**
 * Everything a program can see of a mounted volume. Of a larger file, which is mostly a hole, it
 * reads the pages that `expected` has bytes for, and the last one.
 */
export async function readVolume(
  driver: DiskfsDriver,
  expected?: LogicalTree,
): Promise<LogicalTree> {
  const tree = new Map<string, NodeFacts>()
  const known = new Map<bigint, NodeFacts>()
  const queue = [{ path: "", ino: driver.rootInode }]
  for (const { path, ino } of queue) {
    const facts = known.get(ino) ?? (await readNode(driver, ino, expected?.get(path)?.content))
    known.set(ino, facts)
    tree.set(path, facts)
    if (facts.kind !== NodeKinds.DIRECTORY) continue
    for (const entry of await readEntries(driver, ino)) {
      queue.push({ path: joinPath(path, bytesToKey(entry.name)), ino: entry.ino })
    }
  }
  return tree
}

async function readNode(
  driver: DiskfsDriver,
  ino: bigint,
  expected: SparseBytes | undefined,
): Promise<NodeFacts> {
  const record = await driver.getattr(ROOT_CALLER, ino)
  const { kind, mode, uid, gid, atimeNs, mtimeNs, pendingDigest: pending } = record
  return {
    kind,
    ino,
    mode,
    uid,
    gid,
    atimeNs,
    mtimeNs,
    pending,
    nlink: Number(record.nlink),
    size: Number(record.size),
    sealed: record.inodeSealed || record.treeSealed,
    content: pending === undefined ? await readContent(driver, record, expected) : undefined,
  }
}

async function readContent(
  driver: DiskfsDriver,
  { ino, kind, size }: InodeRecord,
  expected: SparseBytes | undefined,
): Promise<SparseBytes | undefined> {
  if (kind === NodeKinds.SYMLINK) {
    return SparseBytes.of((await driver.readlink(ROOT_CALLER, ino)).target)
  }
  if (kind !== NodeKinds.FILE) return undefined
  const end = Number(size)
  let content = SparseBytes.EMPTY.resize(end)
  for (const offset of offsetsToRead(end, expected)) {
    const bytes = new Uint8Array(Math.min(READ_BYTES, end - offset))
    const count = await driver.readRange(ROOT_CALLER, ino, BigInt(offset), bytes)
    content = content.write(offset, bytes.subarray(0, count))
  }
  return content
}

function offsetsToRead(size: number, expected: SparseBytes | undefined): readonly number[] {
  if (size <= WHOLE_FILE_BYTES) {
    return Array.from({ length: Math.ceil(size / READ_BYTES) }, (_, index) => index * READ_BYTES)
  }
  const last = Math.floor((size - 1) / BLOCK_SIZE)
  const pages = new Set(expected?.pageNumbers).add(last)
  return Array.from(pages, (page) => page * BLOCK_SIZE).filter((offset) => offset < size)
}
