/** The name of a socket of the page in the file tree. Only the page makes and removes it. */
import { EADDRINUSE, EBADF } from "../../../../core/control/errno.ts"
import { newStat, OpenFlag, StoreErrno } from "../../../core.ts"
import type { PageFiles } from "../../page-files.ts"
import type { Directories } from "../directories.ts"
import { ROOT } from "../files/rights.ts"
import { Steps } from "../files/steps.ts"
import { KernelError } from "../kernel-error.ts"

/** On Linux only who may write to the file may connect. The kernel doesn't look at that yet, so for now everybody can. */
const MODE = 0o600
/** In the store, a file that names a row of the kernel's table of sockets. */
const SOCKET = 6

export interface SocketPlace {
  /** A number of `Directories`. */
  readonly directory: number
  /** As the store has it, without a slash. */
  readonly name: string
  /** Whose file it is. That user must be allowed to make it. */
  readonly uid: number
  readonly gid: number
}

export class SocketFile {
  private readonly steps: Steps
  /** The number that no other file ever gets. 0 as long as there is no file. */
  private inode = 0

  private constructor(
    private readonly files: PageFiles,
    /** Keeps the directory, whatever its name becomes, so that the file is found there at the end. */
    private readonly directory: number,
    private readonly place: SocketPlace,
  ) {
    this.steps = new Steps(files)
  }

  /** Nothing is there yet but the way to its directory. */
  static async at(
    files: PageFiles,
    directories: Directories,
    place: SocketPlace,
  ): Promise<SocketFile> {
    const directory = await files.patient(() => {
      files.actFor(ROOT, ROOT)
      const row = rowOf(directories, place.directory)
      return row < 0 ? row : files.open(row, ".", OpenFlag.DIRECTORY | OpenFlag.PATH, 0)
    })
    if (directory < 0) throw refused(-directory)
    return new SocketFile(files, directory, place)
  }

  /** Makes the file for the socket with this number, and answers the file's own. Nobody else can have the name then. */
  async make(socket: number): Promise<number> {
    const { files, place } = this
    let inode = 0
    const errno = await files.patient(() => {
      files.actFor(place.uid, place.gid)
      return files.node(files.inoOf(this.directory), place.name, SOCKET, MODE, (ino) => {
        inode = files.identityOf(ino)
        return socket
      })
    })
    if (errno < 0) throw refused(-errno)
    return (this.inode = inode)
  }

  /** Whatever somebody has put in its place stays. */
  async remove(): Promise<void> {
    const { files, steps, directory, place, inode } = this
    const own = newStat()
    const look = (): number => {
      files.actFor(ROOT, ROOT)
      const errno = files.stat(files.inoOf(directory), place.name, false, own)
      if (errno < 0) return errno
      return files.identityOf(own.row) === inode ? ROOT : -StoreErrno.NOENT
    }
    const unlink = (): number => files.unlink(files.inoOf(directory), place.name)
    try {
      const errno = inode === 0 ? 0 : await steps.inOneHold(look, unlink)
      if (errno < 0 && errno !== -StoreErrno.NOENT) throw refused(-errno)
    } finally {
      await files.patient(() => files.close(directory))
    }
  }
}

function rowOf(directories: Directories, directory: number): number {
  try {
    return directories.rowOf(directory)
  } catch {
    return -EBADF
  }
}
/** Another file with this name is an address in use, as for `bind`. */
const refused = (errno: number): KernelError =>
  new KernelError(errno === StoreErrno.EXIST ? EADDRINUSE : errno, "no file for the socket")
