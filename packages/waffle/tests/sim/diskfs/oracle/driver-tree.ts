import { NodeKinds } from "../../../../core/node-kinds.js"
import type { TmpfsDriver } from "../../../../vfs/tmpfs.js"
import {
  ROOT_CALLER,
  type DirectoryCursor,
  type DirectoryEntry,
  type DirectoryPage,
  type InodeId,
  type InodeRecord,
} from "../../../../vfs/types.js"
import type { SealedNode } from "./operations.js"

const PAGE_ENTRIES = 128

/** The directory reads that every filesystem driver has. */
interface DirectoryReader {
  readDirectory(
    context: typeof ROOT_CALLER,
    inode: InodeId,
    cursor: DirectoryCursor,
    limit: number,
  ): Promise<DirectoryPage>
}

export async function readEntries(
  driver: DirectoryReader,
  inode: InodeId,
): Promise<readonly DirectoryEntry[]> {
  const entries: DirectoryEntry[] = []
  let cursor: DirectoryCursor = {}
  for (;;) {
    const page = await driver.readDirectory(ROOT_CALLER, inode, cursor, PAGE_ENTRIES)
    entries.push(...page.entries)
    if (page.done || !page.nextCursor) return entries
    cursor = page.nextCursor
  }
}

/** The tree at `ino`, as a publication of it seals it. `links` names files that exist already. */
export async function readSource(
  source: TmpfsDriver,
  ino: InodeId,
  links: ReadonlyMap<InodeId, InodeId>,
  known: Map<InodeId, SealedNode>,
): Promise<SealedNode> {
  const seen = known.get(ino)
  if (seen) return seen
  const record = await source.getattr(ROOT_CALLER, ino)
  const { kind, mode, uid, gid } = record
  const base = { kind, mode, uid, gid, linkTo: links.get(ino) }
  const node = { ...base, bytes: await readSourceBytes(source, record) }
  if (kind !== NodeKinds.DIRECTORY) {
    known.set(ino, node)
    return node
  }
  const entries: { readonly name: Uint8Array; readonly node: SealedNode }[] = []
  for (const entry of await readEntries(source, ino)) {
    entries.push({ name: entry.name, node: await readSource(source, entry.ino, links, known) })
  }
  return { ...base, entries }
}

async function readSourceBytes(
  source: TmpfsDriver,
  record: InodeRecord,
): Promise<Uint8Array | undefined> {
  if (record.kind === NodeKinds.SYMLINK) {
    return (await source.readlink(ROOT_CALLER, record.ino)).target
  }
  if (record.kind !== NodeKinds.FILE) return undefined
  const bytes = new Uint8Array(Number(record.size))
  await source.readRange(ROOT_CALLER, record.ino, 0n, bytes)
  return bytes
}
