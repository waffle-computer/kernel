/** Opens a file for a service. The page is root, so it looks itself whether the user of the service may read it. */
import { ActsAs, type FileFacts } from "../../../../core.ts"
import { FileType, OpenFlag, Errno as StoreErrno } from "../../../../tables/files.ts"
import { type FilesInRust, orAgain } from "../../../../core/files-in-rust.ts"
import type { SocketPlace } from "../socket-file.ts"

/** Bits of a mode, for everybody else. */
const MAY_READ = 0o4
const MAY_SEARCH = 0o1
/** How far the bits of the owner and of the group are above those. */
const OF_OWNER = 6
const OF_GROUP = 3
const ROOT = 0
type User = Pick<SocketPlace, "uid" | "gid">

/**
 * One step of a call of the files: a handle of `files`, or a negative errno. `row` is that of the directory. What is opened is what
 * was looked at. If anything about it has changed in between, the step is made again.
 */
export function openReadable(files: FilesInRust, row: number, place: SocketPlace): number {
  if (row < 0) return row
  const folder = files.look(".", { from: row })
  if (typeof folder !== "object") return files.sure(folder)
  if (!folder.stat) return -StoreErrno.NOENT
  // Before the name is looked up. Whoever may not search a directory doesn't learn either which names are missing in it.
  if (!may(folder.stat, place, MAY_SEARCH)) return -StoreErrno.ACCES
  const facts = files.look(place.name, { from: row })
  if (typeof facts !== "object") return files.sure(facts)
  const { stat } = facts
  if (!stat) return -StoreErrno.NOENT
  if (stat.type !== FileType.FILE) return -StoreErrno.NOTSUP
  if (!may(stat, place, MAY_READ)) return -StoreErrno.ACCES
  const beside = { acts: ActsAs.Itself, from: row, expected: stat, changed: stat }
  return orAgain(files.sure(files.open(place.name, OpenFlag.READ | OpenFlag.NOFOLLOW, 0, beside)))
}

function may(file: FileFacts, user: User, bit: number): boolean {
  return user.uid === ROOT || ((file.mode >> placeOf(file, user)) & bit) !== 0
}
/** The tables have these numbers with a sign. */
function placeOf(file: FileFacts, { uid, gid }: User): number {
  if (file.uid >>> 0 === uid) return OF_OWNER
  return file.gid >>> 0 === gid ? OF_GROUP : 0
}
