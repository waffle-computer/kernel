/** What the store says of a file, in the words of `RootedFilesystem`. */
import { nsAt } from "../../../../store/time.ts"
import { FileSystem } from "../../../abi/file-calls.ts"
import { FileType, type Stat as StoreStat, Time } from "../../../tables/files.ts"
import { FIRST_VOLUME } from "../../../tables/store.ts"
import { entryVersion, inodeVersion } from "../../own/rooted/versions.ts"
import type { Named } from "../../own/rooted/folder.ts"
import type { Saved } from "../../own/files/saving.ts"
import type { InodeStat, NodeKind, PathStat, SyncResult } from "../../types/rooted.ts"

const BLOCK_BYTES = 512
const KINDS: ReadonlyMap<number, NodeKind> = new Map([
  [FileType.FILE, "file"],
  [FileType.DIR, "directory"],
  [FileType.LINK, "symlink"],
  [FileType.FIFO, "fifo"],
  [FileType.CHAR, "device"],
])
/** The kernel has a type of its own only for what a path can open. A socket has none. */
export const kindOf = (type: number): NodeKind => KINDS.get(type) ?? "socket"

/** The same number that programs see. */
const deviceOf = (volume: number): bigint => BigInt(FileSystem.FILES + volume)

export function inodeStat(stat: StoreStat): InodeStat {
  const { ino, nlink, size, mode, uid, gid, times, type, volume, aux } = stat
  return {
    kind: kindOf(type),
    dev: deviceOf(volume),
    ino: BigInt(ino),
    nlink: BigInt(nlink),
    size: BigInt(size),
    blocks: BigInt(Math.ceil(size / BLOCK_BYTES)),
    mode,
    uid,
    gid,
    atimeNs: nsAt(times, Time.ACCESSED),
    mtimeNs: nsAt(times, Time.MODIFIED),
    ctimeNs: nsAt(times, Time.CHANGED),
    ...(type === FileType.CHAR && { rdev: BigInt(aux) }),
    version: inodeVersion(stat),
  }
}
export const pathStat = (named: Named): PathStat => ({
  ...inodeStat(named.stat),
  version: entryVersion(named.stat, named),
})

/** For one volume. Only the first one can be on a disk. */
export function syncResult(volume: number, { isDurable, commits, through }: Saved): SyncResult {
  const throughMutation = BigInt(through)
  if (!isDurable || volume !== FIRST_VOLUME) return { kind: "volatile", throughMutation }
  return { kind: "durable", volume: String(volume), commit: BigInt(commits), throughMutation }
}
