/** The name of a socket of the page in the file tree. Only the page makes and removes it, and each core does that in its own way. */
import { EADDRINUSE, EBADF } from "../../../../core/control/errno.ts"
import type { SocketName } from "../../../core/host-calls.ts"
import { Errno as StoreErrno } from "../../../tables/files.ts"
import type { Connection, Outside } from "../../../sockets/outside.ts"
import type { Directories } from "../directories.ts"
import { KernelError } from "../../../tables/kernel-error.ts"

export interface SocketPlace extends SocketName {
  /** A number of `Directories`. */
  readonly directory: number
}
export interface SocketFile {
  /** Makes the file for this socket of `outside`, which has its name from then on. Nobody else can have the name then. */
  give(outside: Outside, socket: Connection): Promise<void>
  /** Whatever somebody has put in its place stays. */
  remove(): Promise<void>
}

/** The row of the directory, or a negative errno. */
export function rowOf(directories: Directories, { directory }: SocketPlace): number {
  try {
    return directories.rowOf(directory)
  } catch {
    return -EBADF
  }
}
/** Another file with this name is an address in use, as for `bind`. */
export const refused = (errno: number): KernelError =>
  new KernelError(errno === StoreErrno.EXIST ? EADDRINUSE : errno, "no file for the socket")
