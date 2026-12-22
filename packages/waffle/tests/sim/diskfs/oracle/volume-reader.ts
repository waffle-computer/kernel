import { NodeKinds } from "../../../../core/node-kinds.js"
import { bytesToKey } from "../../../../vfs/bytes.js"
import type { DiskfsDriver } from "../../../../vfs/diskfs/engine.js"
import {
  BLOCK_SIZE,
  ROOT_CALLER,
  type InodeId,
  type InodeRecord,
  type NodeKind,
} from "../../../../vfs/types.js"
import { factsOf, joinPath, type LogicalTree, type NodeFacts } from "./logical-tree.js"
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
  const queue: Found[] = [{ path: "", ino: driver.rootInode, kind: NodeKinds.DIRECTORY }]
  for (const { path, ino, kind } of queue) {
    const facts = known.get(ino) ?? (await readNode(driver, ino, expected?.get(path)?.content))
    known.set(ino, facts)
    tree.set(path, facts)
    // The directory and the inode both say what it is. No tree has the name of the second here.
    if (facts.kind !== kind) tree.set(joinPath(path, kind), { ...facts, kind })
    if (facts.kind === NodeKinds.DIRECTORY) queue.push(...(await readNames(driver, path, ino)))
  }
  return tree
}

interface Found {
  readonly path: string
  readonly ino: InodeId
  readonly kind: NodeKind
}

/** A name that is listed again gets a path no name can have, so that the first cannot hide it. */
async function readNames(
  driver: DiskfsDriver,
  directory: string,
  inode: InodeId,
): Promise<readonly Found[]> {
  const paths = new Set<string>()
  return (await readEntries(driver, inode)).map(({ name, ino, kind }) => {
    const path = joinPath(directory, bytesToKey(name))
    const again = paths.has(path) ? joinPath(path, "") : path
    paths.add(path)
    return { path: again, ino, kind }
  })
}

async function readNode(
  driver: DiskfsDriver,
  ino: bigint,
  expected: SparseBytes | undefined,
): Promise<NodeFacts> {
  const record = await driver.getattr(ROOT_CALLER, ino)
  const facts = factsOf(record, driver.devId)
  // A file that waits for its bytes has none to read.
  if (facts.pending !== undefined) return facts
  return { ...facts, content: await readContent(driver, record, expected) }
}

async function readContent(
  driver: DiskfsDriver,
  { ino, kind, size }: InodeRecord,
  expected: SparseBytes | undefined,
): Promise<SparseBytes | undefined> {
  if (kind === NodeKinds.SYMLINK) {
    const { target, magicLink } = await driver.readlink(ROOT_CALLER, ino)
    if (magicLink) throw new Error("A link of a volume leads to where its target says")
    return SparseBytes.of(target)
  }
  if (kind !== NodeKinds.FILE) return undefined
  const end = Number(size)
  let content = SparseBytes.EMPTY.resize(end)
  for (const offset of offsetsToRead(end, expected)) {
    const bytes = new Uint8Array(Math.min(READ_BYTES, end - offset))
    const count = await driver.readRange(ROOT_CALLER, ino, BigInt(offset), bytes)
    // The file is as long as its reader is told, whatever its record says.
    if (count !== bytes.byteLength) return content.resize(offset + count)
    content = content.write(offset, bytes)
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
