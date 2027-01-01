/** What the tables and the tree say of the names in each folder, for `namesAtOdds`. */
import { volumeIn } from "../../../../kernel/tables/mounts.ts"
import { hashOf } from "../../../../kernel/tables/name-hash.ts"
import { FileType } from "../../../../kernel/tables/files.ts"
import {
  DentryField as D,
  DentryFlag,
  fileAt,
  FIRST_VOLUME,
  Head,
  InodeField as I,
} from "../../../../kernel/tables/store.ts"
import type { SharedDisk } from "../../../../store/disk/disk.ts"
import { readNames } from "../../../../store/disk/saved-names.ts"
import { TYPE_SHIFT } from "../../../../store/log/records.ts"
import { nameReader } from "../../../kernel/audit/names.ts"
import type { Tables } from "../../../kernel/audit/tables.ts"
import {
  type Away,
  AwayKind,
  type FolderNames,
  type NameInMemory,
  type NameOnDisk,
} from "./names-at-odds.ts"

/** The folders of the disk's volume that have a row and a name. */
export function* foldersIn(
  tables: Tables,
  disk: Pick<SharedDisk, "index">,
): Generator<FolderNames> {
  const { w, at } = tables
  const removed = removedIn(tables)
  for (let row = 1; row < w[Head.INODE_HIGH]!; row++) {
    const inode = at.inode + row * I.WORDS
    const isFolder = w[inode + I.MODE]! >>> TYPE_SHIFT === FileType.DIR
    if (!isFolder || volumeIn(w, at, row) !== FIRST_VOLUME || w[inode + I.NLINK] === 0) continue
    const folder = fileAt(w, at, row)
    yield {
      folder,
      onDisk: onDiskIn(disk, folder),
      inMemory: inMemoryOf(tables, inode),
      removed: removed.get(row) ?? new Set(),
      away: awayOf(tables, inode),
    }
  }
}

function onDiskIn({ index }: Pick<SharedDisk, "index">, folder: number): Map<number, NameOnDisk> {
  const names = readNames(index, folder).map(({ cookie, name, length }) => {
    const text = String.fromCharCode(
      ...new Uint8Array(name.buffer, name.byteOffset, name.byteLength).subarray(0, length),
    )
    return [cookie, { name: text, hash: hashOf(name, length) }] as const
  })
  return new Map(names)
}
function inMemoryOf(tables: Tables, inode: number): Map<number, NameInMemory> {
  const { w, at } = tables
  const nameAt = nameReader(tables)
  const names = new Map<number, NameInMemory>()
  for (let name = w[inode + I.FIRST]!; name !== 0;) {
    const entry = at.dentry + name * D.WORDS
    names.set(w[entry + D.COOKIE]!, { name: nameAt(entry), isUnsaved: w[entry + D.DIRTY] !== 0 })
    name = w[entry + D.NEXT]!
  }
  return names
}
/** By the rows of their folders. */
function removedIn({ w, at }: Tables): ReadonlyMap<number, ReadonlySet<number>> {
  const removed = new Map<number, Set<number>>()
  for (let name = 1; name < w[Head.DENTRY_HIGH]!; name++) {
    const entry = at.dentry + name * D.WORDS
    const parent = w[entry + D.PARENT]!
    if (parent === 0 || (w[entry + D.LENGTH]! & DentryFlag.GONE) === 0) continue
    const cookies = removed.get(parent) ?? new Set()
    removed.set(parent, cookies.add(w[entry + D.COOKIE]!))
  }
  return removed
}
function awayOf({ w }: Tables, inode: number): Away {
  if (w[inode + I.ABSENT] === 0) return { kind: AwayKind.NONE }
  return { kind: AwayKind.ALL, count: w[inode + I.COUNT]! }
}
