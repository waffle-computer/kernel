/**
 * What the page makes in the tree for the system itself, besides what it begins with. All of these can be made again, and then only
 * change what is not so yet. Each answers what can't be made, and why.
 */
import { USER } from "../../core-ts/combined/kernel/layout.ts"
import { SYSTEM_PAGES } from "../../core-ts/files/src/shared/layout.ts"
import { directoryOf } from "../../late/start-names.ts"
import type { ListsInRust, Patient, Refused } from "../lists-in-rust.ts"
import { Making, type Order, type Owner } from "../making.ts"

type Done = Promise<Refused | undefined>
const OF_USER: Owner = { uid: USER, gid: USER }
const Mode = { DIRECTORY: 0o755, READ_ONLY: 0o444, DEVICE: 0o666 } as const

export interface TextFile {
  readonly path: string
  readonly bytes: Uint8Array
  readonly mode: number
}

export class SystemInRust {
  constructor(private readonly lists: ListsInRust) {}

  /** A volume for the time zones, unless somebody has put some into that folder, and `link`, which says the page's own. */
  zones(files: Patient, folder: string, link: { path: string; target: string }): Done {
    return this.lists.make(files, [
      { kind: Making.DIRECTORY, path: folder },
      {
        kind: Making.MOUNT,
        path: folder,
        mode: Mode.DIRECTORY,
        pages: SYSTEM_PAGES,
        hasOwnRoom: true,
        namesCome: true,
        ifEmpty: true,
      },
      { kind: Making.DIRECTORY, path: directoryOf(link.path) },
      { kind: Making.LINK, ...link, isOurs: true },
    ])
  }
  /** A directory whose names come when somebody asks for them. */
  zoneFolder(files: Patient, path: string): Done {
    return this.lists.make(files, [{ kind: Making.DIRECTORY, path, namesCome: true }])
  }
  /** A file whose bytes come when somebody reads them. */
  zone(files: Patient, path: string, source: Int32Array, size: number): Done {
    const mode = Mode.READ_ONLY
    return this.lists.make(files, [{ kind: Making.LATER, path, mode, source, size }])
  }
  /** Files with these bytes. Without `replaces`, what is there already stays. */
  texts(files: Patient, all: readonly TextFile[], replaces = false): Done {
    const orders = all.flatMap((file): Order[] => [
      { kind: Making.DIRECTORY, path: directoryOf(file.path) },
      { kind: Making.TEXT, ...file, replaces },
    ])
    return this.lists.make(files, orders)
  }
  /** A device of the programs' user. */
  device(files: Patient, path: string, device: number): Done {
    const mode = Mode.DEVICE
    return this.lists.make(files, [{ kind: Making.DEVICE, path, device, mode, owner: OF_USER }])
  }
  /** A directory in which programs may write. */
  openDirectory(files: Patient, path: string): Done {
    const order: Order = { kind: Making.DIRECTORY, path, isNeeded: true, owner: OF_USER }
    return this.lists.make(files, [order])
  }
  giveMode(files: Patient, path: string, mode: number): Done {
    return this.lists.make(files, [{ kind: Making.ATTRIBUTES, path, mode }])
  }
}
