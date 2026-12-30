/** What the store says of a file, in the words of the page's calls. */
import type { Entry, EntryMetadata, PathStat, ResolvedEntry } from "../../types/files.ts"
import type { SyncResult } from "../../types/rooted.ts"
import type { FileFacts } from "../../../core.ts"
import { FileSystem } from "../../../abi/file-calls.ts"
import { FileType, Time } from "../../../tables/files.ts"
import { FIRST_VOLUME } from "../../../tables/store.ts"
import { msAt } from "../../../../store/time.ts"
import type { Looked, Resolved } from "../../own/files/tree.ts"
import type { Saved } from "../../own/files/saving.ts"
import type { Found } from "../../own/files/steps.ts"

type Kind = PathStat["kind"]
/** A device is a file for the page. */
const KINDS: ReadonlyMap<number, Kind> = new Map([
  [FileType.FILE, "file"],
  [FileType.CHAR, "file"],
  [FileType.DIR, "dir"],
  [FileType.LINK, "symlink"],
  [FileType.FIFO, "fifo"],
])
/** The kernel has a type of its own only for what a path can open. A socket has none. */
const kindOf = ({ type }: FileFacts): Kind => KINDS.get(type) ?? "socket"

export function statOf({ stat, target }: Found, isPending: boolean): PathStat {
  const { ino, nlink, size, mode, times, volume } = stat
  return {
    kind: kindOf(stat),
    // The same number that programs see.
    dev: FileSystem.FILES + volume,
    ino,
    nlink,
    size,
    atime: msAt(times, Time.ACCESSED),
    mtime: msAt(times, Time.MODIFIED),
    ctime: msAt(times, Time.CHANGED),
    mode,
    ...(target !== undefined && { target }),
    ...(isPending && { pending: true }),
  }
}
function metadataOf({ stat, target = "" }: Found): EntryMetadata {
  const { ino, times } = stat
  const shared = { ino, mtime: msAt(times, Time.MODIFIED), ctime: msAt(times, Time.CHANGED) }
  const kind = kindOf(stat)
  return kind === "symlink" ? { ...shared, kind, target } : { ...shared, kind }
}
export function entryOf(found: Looked): Entry {
  const metadata = metadataOf(found)
  if (metadata.kind !== "dir") return metadata
  const all = Array.from(
    found.children ?? [],
    ([name, child]) => [name, metadataOf(child)] as const,
  )
  return { ...metadata, children: new Map(all) }
}
export function resolvedOf({ path, stat, target = "" }: Resolved): ResolvedEntry {
  const kind = kindOf(stat)
  return kind === "symlink" ? { path, kind, target } : { path, kind }
}

/** One for each volume. */
export function syncResults({ isDurable, commits, through, volatile }: Saved): SyncResult[] {
  const throughMutation = BigInt(through)
  const inMemory = Array.from({ length: volatile }, (): SyncResult => ({
    kind: "volatile",
    throughMutation,
  }))
  if (!isDurable) return inMemory
  const volume = String(FIRST_VOLUME)
  const disk: readonly SyncResult[] = [
    { kind: "durable", volume, commit: BigInt(commits), throughMutation },
  ]
  return disk.concat(inMemory)
}
