/** Mounts folders of the computer for a runtime in Node or Bun, one at a time. */
import { Errno, VfsErrnoError } from "../../../vfs/errno.ts"
import type { Scheduler } from "../../core/host/scheduler.ts"
import type { FolderOrder } from "../../page/api/mounts/options.ts"
import type { HostFolders } from "../../page/api/page.ts"
import type { CountedMemory } from "../../page/memory/counted-memory.ts"
import { toStore } from "../../page/own/files/paths.ts"
import { failure, must } from "../../page/own/files/steps.ts"
import type { Threads } from "../threads.ts"
import { type Computer, computer as ownComputer, isSame, type Seen } from "./computer.ts"
import { ForThreads, PAGE_TURN } from "./for-threads.ts"
import { pageFolder } from "./install.ts"
import { isStorage, nameOf, System } from "./systems.ts"
import { Table, TABLE_BYTES, TOP } from "./table.ts"
import { Turn, TURN_WORDS } from "./turn.ts"
import type { Entry } from "./walk.ts"

const LINUX = "linux"
const refused = (why: string): VfsErrnoError => new VfsErrnoError(Errno.ENOTSUP, why)

export class Folders implements HostFolders {
  /** There once a folder was mounted. */
  private shared: ForThreads | undefined
  private readonly files
  constructor(
    kernel: Scheduler,
    private readonly memory: Pick<CountedMemory, "make">,
    private readonly threads: Pick<Threads, "share">,
    private readonly computer: Computer = ownComputer,
  ) {
    this.files = pageFolder(kernel, computer)
  }

  open(order: FolderOrder): void {
    if (process.platform !== LINUX)
      throw refused(`A folder of the computer needs Linux, and this is ${process.platform}`)
    const { computer } = this
    const name = toStore(order.hostPath)
    const top = must(computer.openTop(order.hostPath), name)
    try {
      const seen = computer.look(top)
      if (typeof seen === "number") throw failure(-seen, name)
      this.mustBeFit(top, seen, order.hostPath)
      this.enter({ file: top, seen, isShut: false }, must(computer.mountOf(top), name), order)
    } catch (error) {
      computer.close(top)
      throw error
    }
  }
  /** Files can only be found by their descriptors in the `/proc` of this very process, and only storage has files for programs. */
  private mustBeFit(top: number, seen: Seen, hostPath: string): void {
    const { computer } = this
    const byName = computer.systemOfNames() === System.PROC ? computer.lookByName(top) : undefined
    if (typeof byName !== "object" || !isSame(byName, seen))
      throw refused("A folder of the computer needs /proc of this process")
    const system = computer.systemOf(top)
    if (typeof system === "number") throw failure(-system, toStore(hostPath))
    if (!isStorage(system))
      throw refused(
        `${hostPath} is on a file system of the kind ${nameOf(system)}, which programs may not use`,
      )
  }
  private enter(top: Entry, mount: number, order: FolderOrder): void {
    const { table } = (this.shared ??= this.newTable())
    // Also when a program is still in a call with the last one.
    if (!table.takeRow(TOP))
      throw new VfsErrnoError(
        Errno.EBUSY,
        "A runtime can have one folder of the computer at a time",
      )
    const { readOnly, noexec, crossMounts, owner } = order
    table.mounted({ mount, readOnly, noexec, crossMounts, owner })
    table.set(TOP, top)
    table.leave(TOP)
  }
  private newTable(): ForThreads {
    const table = new Table(this.memory.make(TABLE_BYTES))
    // Nobody ends the page, so nobody else has to see its turn.
    const turn = new Turn(new Int32Array(TURN_WORDS))
    this.files.share({ table, turn, thread: PAGE_TURN })
    const shared = new ForThreads(table, this.computer)
    this.threads.share(shared)
    return shared
  }
  async close(): Promise<void> {
    const shared = this.shared!
    const { table } = shared
    // Nobody gets in from now on. But the page stays until all others are out, and closes itself what it has opened itself: when it
    // is a Worker of Node, that closes at its end each descriptor that it has opened and not closed, by its number.
    table.shut()
    await shared.whenClosed()
    for (const top of table.leave(TOP)) this.computer.close(top)
  }
  /** The runtime is over. Its threads have ended, but for those that the computer still has in a call. */
  end(): void {
    for (const file of this.shared?.table.left() ?? []) this.computer.close(file)
    this.shared = undefined
  }
}
