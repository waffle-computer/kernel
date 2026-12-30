/** With the core in Rust, one call makes the file and gives the socket its name. */
import { ActsAs, type PageFilesInRust } from "../../../core.ts"
import { FIRST_VOLUME } from "../../../tables/store.ts"
import { OpenFlag, Errno as StoreErrno, type Stat as StoreStat } from "../../../tables/files.ts"
import type { Connection, Outside } from "../../../sockets/outside.ts"
import type { PageFiles } from "../../page-files.ts"
import type { Directories } from "../directories.ts"
import { refused, rowOf, type SocketFile, type SocketPlace } from "./socket-file.ts"

const DIRECTORY = OpenFlag.DIRECTORY | OpenFlag.READ

export class SocketFileInRust implements SocketFile {
  /** The number that no other file ever gets. 0 as long as there is no file. */
  private inode = 0

  private constructor(
    private readonly files: PageFiles,
    private readonly inRust: PageFilesInRust,
    /** Keeps the directory, whatever its name becomes, so that the file is found there at the end. */
    private readonly directory: number,
    private readonly place: SocketPlace,
  ) {}

  /** Nothing is there yet but the way to its directory. */
  static async at(
    files: PageFiles,
    inRust: PageFilesInRust,
    directories: Directories,
    place: SocketPlace,
  ): Promise<SocketFile> {
    const directory = await files.patient(() => {
      const row = rowOf(directories, place)
      const beside = { acts: ActsAs.Itself, from: row }
      return row < 0 ? row : inRust.sure(inRust.open(".", DIRECTORY, 0, beside))
    })
    if (directory < 0) throw refused(-directory)
    return new SocketFileInRust(files, inRust, directory, place)
  }
  private get row(): number {
    return this.files.inoOf(this.directory)
  }

  async give(outside: Outside, socket: Connection): Promise<void> {
    const { files, inRust, place } = this
    const errno = await files.patient(() => {
      outside.mustBeOpen(socket)
      const own = { slot: outside.slot, fd: socket.fd }
      const { answer, inode } = inRust.bindSocket(own, this.row, place)
      this.inode = inode
      return answer
    })
    if (errno < 0) throw refused(-errno)
  }

  async remove(): Promise<void> {
    const { files, inode } = this
    try {
      const errno = inode === 0 ? 0 : await files.patient(() => this.unlink())
      if (errno < 0) throw refused(-errno)
    } finally {
      await files.patient(() => files.close(this.directory))
    }
  }
  private unlink(): number {
    const { inRust, inode, place, row } = this
    const facts = inRust.look(place.name, { from: row })
    if (typeof facts !== "object") return inRust.sure(facts)
    const { stat } = facts
    // Somebody has removed it, or has put something else in its place.
    if (!stat || numberOf(stat) !== inode) return 0
    // It only has to be the same file. Whoever changes its mode again and again could hold up the page otherwise.
    const asSeen = { acts: ActsAs.Itself, from: row, expected: stat }
    const errno = inRust.sure(inRust.unlink(place.name, asSeen))
    return hasLostName(errno) ? 0 : errno
  }
}
/** Another file has the name since the look, or none has. */
const hasLostName = (errno: number): boolean =>
  errno === -StoreErrno.AGAIN || errno === -StoreErrno.NOENT
/** Files in memory have numbers of their own, and those are below 0. */
const numberOf = ({ volume, ino }: StoreStat): number => (volume === FIRST_VOLUME ? ino : -ino)
