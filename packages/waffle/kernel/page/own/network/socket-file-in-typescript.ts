/** With the core in TypeScript, the page makes a file with the number of the socket, and then gives the socket the number of the file. */
import { Domain, newAddress } from "../../../tables/sockets.ts"
import { newStat, OpenFlag, Errno as StoreErrno } from "../../../tables/files.ts"
import type { Connection, Outside } from "../../../sockets/outside.ts"
import { addedTo } from "../../../core-install.ts"
import { inTypeScript } from "../page-in-typescript.ts"
import type { FilesInTypescript } from "../files-in-typescript.ts"
import type { Directories } from "../directories.ts"
import { ROOT } from "../files/rights.ts"
import { Steps } from "../files/steps.ts"
import { refused, rowOf, type SocketFile, type SocketPlace } from "./socket-file.ts"

/** On Linux only who may write to the file may connect. The kernel doesn't look at that yet, so for now everybody can. */
const MODE = 0o600
/** In the store, a file that names a row of the kernel's table of sockets. */
const SOCKET = 6

export class SocketFileInTypeScript implements SocketFile {
  private readonly steps: Steps
  /** The number that no other file ever gets. 0 as long as there is no file. */
  private inode = 0

  private constructor(
    private readonly files: FilesInTypescript,
    /** Keeps the directory, whatever its name becomes, so that the file is found there at the end. */
    private readonly directory: number,
    private readonly place: SocketPlace,
  ) {
    this.steps = new Steps(files)
  }

  /** Nothing is there yet but the way to its directory. */
  static async at(
    files: FilesInTypescript,
    directories: Directories,
    place: SocketPlace,
  ): Promise<SocketFile> {
    const directory = await files.patient(() => {
      files.actFor(ROOT, ROOT)
      const row = rowOf(directories, place)
      return row < 0 ? row : files.open(row, ".", OpenFlag.DIRECTORY | OpenFlag.PATH, 0)
    })
    if (directory < 0) throw refused(-directory)
    return new SocketFileInTypeScript(files, directory, place)
  }

  async give(outside: Outside, socket: Connection): Promise<void> {
    const { kernel, slot } = outside
    const { sockets } = addedTo(inTypeScript(kernel))
    const { number } = await outside.factsOf(socket)
    const inode = await this.make(number)
    const name = Uint8Array.from(this.place.name, (char) => char.charCodeAt(0))
    const address = { ...newAddress(), domain: Domain.UNIX, name, inode }
    await outside.must(socket, (_, fd) => sockets.bind(kernel.file(slot, fd), address))
  }
  private async make(socket: number): Promise<number> {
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
