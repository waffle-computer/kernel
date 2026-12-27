/** The page's own calls to the file store, and what it makes in there for the system. */
import { Errno } from "../core-ts/combined/kernel/layout.ts"
import { ROOT_INO } from "../core-ts/files/src/store.ts"
import { FilesInRust } from "./files-in-rust.ts"
import { ImageInRust } from "./install/image-in-rust.ts"
import { ListsInRust, type Patient } from "./lists-in-rust.ts"
import { LocksInRust } from "./locks-in-rust.ts"
import { type LaterOrder, Making, type Order } from "./making.ts"
import { MountsInRust } from "./mounts-in-rust.ts"
import { type Beside, PAGE_ITSELF, type PageCore } from "./page.ts"
import { PlacesInRust } from "./install/places-in-rust.ts"
import { ActsAs, PageErrno } from "./shared-numbers.ts"
import { SystemInRust } from "./install/system-in-rust.ts"

type Later = Pick<LaterOrder, "mode" | "size" | "source">

export class PageFilesInRust extends FilesInRust {
  /** For `installImage`. */
  readonly image: ImageInRust
  readonly mounts: MountsInRust
  readonly system: SystemInRust
  readonly locks: LocksInRust
  private readonly lists: ListsInRust

  constructor(core: PageCore, slot = PAGE_ITSELF) {
    super(core, slot)
    this.lists = new ListsInRust(core)
    this.image = new ImageInRust(core, this, this.lists)
    this.mounts = new MountsInRust(core, this)
    this.system = new SystemInRust(this.lists)
    this.locks = new LocksInRust(core)
  }
  /** One more process of the page for `open`, or a negative errno. */
  newProcess(): number {
    return this.core.newProcess()
  }
  /** A file whose bytes come later, at a path that the page has looked at. It belongs to whom the page acts for there. */
  makeLater(path: string, later: Later, beside: Beside): number {
    return this.asSeen({ kind: Making.LATER, path, ...later, asSeen: true }, beside)
  }
  /** From now on, programs ask the page for what is missing in this directory, if it still is the one that the page has seen. */
  awaitNames(path: string, seen: Beside["expected"]): number {
    const beside = { acts: ActsAs.Itself, from: ROOT_INO, expected: seen }
    return this.asSeen({ kind: Making.ATTRIBUTES, path, namesCome: true, asSeen: true }, beside)
  }
  /** Gives a file that the page has looked at to somebody else. */
  chown(path: string, uid: number, beside: Beside): number {
    const owner = { uid, gid: uid }
    return this.asSeen({ kind: Making.ATTRIBUTES, path, owner, asSeen: true }, beside)
  }
  /** As the other calls that change something: once more as the programs' user where the page isn't root. */
  private asSeen(order: Order, beside: Beside): number {
    const errno = this.lists.now(order, beside)
    if (errno !== -PageErrno.NOTCAPABLE) return errno
    if (beside.acts === ActsAs.Itself) return -Errno.AGAIN
    return this.lists.now(order, { ...beside, acts: ActsAs.User })
  }
  /** For `Places`. */
  placesOf(files: Patient): PlacesInRust {
    return new PlacesInRust(this.core, this, this.lists, files)
  }
}
