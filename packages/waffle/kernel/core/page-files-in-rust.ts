/** The page's own calls to the file store, and what it makes in there for the system. */
import { Errno } from "../tables/layout.ts"
import type { SharedLock } from "../tables/shared-lock.ts"
import { ROOT_INO } from "../tables/files.ts"
import { AREA } from "./area.ts"
import { type Descriptor, FilesInRust } from "./files-in-rust.ts"
import type { Bound, SocketName } from "./host-calls.ts"
import { QuestionsInRust } from "./questions-in-rust.ts"
import { PageFileRows } from "./page-file-rows.ts"
import { ImageInRust } from "./install/image-in-rust.ts"
import { ListsInRust, type Patient } from "./lists-in-rust.ts"
import { LocksInRust } from "./locks-in-rust.ts"
import { type LaterOrder, Making, type Order } from "./making.ts"
import { MountsInRust } from "./mounts-in-rust.ts"
import { type Beside, PAGE_ITSELF, type PageCore } from "./page.ts"
import { PlacesInRust } from "./install/places-in-rust.ts"
import { ActsAs, Answer, PageErrno } from "./shared-numbers.ts"
import { SystemInRust } from "./install/system-in-rust.ts"

type Later = Pick<LaterOrder, "mode" | "size" | "source">

export class PageFilesInRust extends FilesInRust {
  readonly rows: PageFileRows
  readonly questions: QuestionsInRust
  /** For `installImage`. */
  readonly image: ImageInRust
  readonly mounts: MountsInRust
  readonly system: SystemInRust
  readonly locks: LocksInRust
  private readonly lists: ListsInRust

  constructor(core: PageCore, slot = PAGE_ITSELF) {
    super(core, slot)
    this.rows = new PageFileRows(core.kernel)
    this.questions = new QuestionsInRust(core)
    this.lists = new ListsInRust(core)
    this.image = new ImageInRust(core, this, this.lists)
    this.mounts = new MountsInRust(core, this)
    this.system = new SystemInRust(this.lists)
    this.locks = new LocksInRust(core)
  }
  get lock(): SharedLock {
    return this.core.kernel.mutex
  }
  /** Read while readdir delivers ".". Computed directories have bounded cookies and no stored count. */
  namesAtStart(handle: number): number {
    if (this.rows.isComputed(this.rows.rowOf(handle))) return Infinity
    const { view, withoutLock } = this.core
    return view.getUint32(withoutLock.stage.byteOffset - AREA.STAGE + AREA.OUT, true)
  }
  /** A copy can be interrupted between taking its pages and committing them. */
  givePagesBack(): void {
    const core = this.core.needed
    const answer = core.locked("give_pages_back", core.caller(0))
    if (answer !== Answer.DONE) throw new Error(`Cannot release the page's file buffers: ${answer}`)
  }
  reapStep(): boolean {
    return this.core.needed.reapStep()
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
  /** Makes a file for a Unix socket of the page, in the directory with this row, and gives the socket its name. `BLOCK` as elsewhere. */
  bindSocket({ slot, fd }: Descriptor, directory: number, name: SocketName): Bound {
    let bound: Bound | undefined
    const answer = this.core.needing({ acts: ActsAs.Itself, from: directory }, (core) => {
      bound = core.bindToFile(slot, fd, name)
      return bound.answer
    })
    return { answer, inode: bound?.inode ?? 0 }
  }
  /** For `Places`. */
  placesOf(files: Patient): PlacesInRust {
    return new PlacesInRust(this.core, this, this.lists, files)
  }
}
