/** The folder of a tree in the tables of a test, without a runtime or threads. */
import type { WorkerCalls, WorkerKernel } from "../../../../../../kernel/worker/task/binding.ts"
import type { Computer } from "../../../../../../kernel/node/folder/computer.ts"
import { Folders } from "../../../../../../kernel/node/folder/folders.ts"
import type { ForThreads } from "../../../../../../kernel/node/folder/for-threads.ts"
import {
  folderInThread,
  folderOnPage,
  inThread,
  pageFolder,
} from "../../../../../../kernel/node/folder/install.ts"
import {
  type MountedAs,
  Table,
  TABLE_BYTES,
  TOP,
} from "../../../../../../kernel/node/folder/table.ts"
import { Turn, TURN_WORDS } from "../../../../../../kernel/node/folder/turn.ts"
import { type FolderOrder, MountKind } from "../../../../../../kernel/page/api/mounts/options.ts"
import type { HostOptions } from "../../../../../../kernel/worker/options.ts"
import { mountOutside } from "../../../../core/outside.ts"
import { comparisonKernel } from "../../../../processes.ts"
import { holderOf } from "../../../../lock-keeper.ts"
import { makeWorld, type World } from "../../../../world.ts"
import { computerWith, lookedAt, type Tree } from "./tree.ts"

const OWNER = { uid: 0, gid: 0 }
/** The thread of all Workers that no test ends. Each notes for itself where it is. */
const NOBODY_ENDS_IT = 0

/**
 * Fails when a thread takes a turn of the table while it has the kernel's lock, or takes that lock while it has a turn. Two threads that do
 * it in different orders could wait for each other for ever.
 */
class InOrder extends Table {
  private turns = 0
  constructor(
    buffer: SharedArrayBuffer,
    private readonly kernel: WorkerKernel,
  ) {
    super(buffer)
    const { core, mutex } = kernel
    if (!core) {
      const take = mutex.take.bind(mutex)
      mutex.take = () => this.withoutTurn(take)
      return
    }
    // Every call of the core in Rust that may take the lock says first who makes it.
    const caller = core.caller.bind(core)
    core.caller = (slot) => this.withoutTurn(() => caller(slot))
  }
  private withoutTurn<Result>(work: () => Result): Result {
    if (this.turns > 0) throw new Error("it asks for the lock of the kernel, and has a turn")
    return work()
  }
  protected override takeTurn(turn: number, thread: number): void {
    if (holderOf(this.kernel) === this.kernel.worker + 1)
      throw new Error("it waits for a turn, and has the lock")
    super.takeTurn(turn, thread)
    this.turns++
  }
  protected override giveTurn(turn: number): void {
    this.turns--
    super.giveTurn(turn)
  }
}

/**
 * Mounts it at `FOLDER` for these Workers of one system. `own` are the calls to the computer that the test answers itself, and `asked`
 * the options that matter.
 */
export function mountIn(
  worlds: readonly [World, ...World[]],
  tree: Tree,
  own: Partial<Computer>,
  asked: Partial<MountedAs> = {},
): Table {
  mountOutside(worlds[0])
  const { table, install } = folderOf(tree, own, asked)
  for (const world of worlds) {
    install(world.calls)
    world.by.beginAnew()
  }
  return table
}
/** Another Worker, which makes its calls as this thread, so that it can be ended. */
export function joins(
  world: World,
  table: Table,
  thread: number,
  own: Partial<Computer> = {},
): void {
  attach(world.calls, table, thread, computerWith(own))
  world.by.beginAnew()
}

type Install = NonNullable<HostOptions["elsewhere"]>

/** The program lookup uses the same folder binding that serves guest calls. */
export function programsOf(tree: Tree, own: Partial<Computer> = {}): Install {
  return folderOf(tree, own).install
}

function folderOf(
  tree: Tree,
  own: Partial<Computer>,
  asked: Partial<MountedAs> = {},
): { readonly table: Table; readonly install: Install } {
  const computer = computerWith(own)
  const table = new Table(new SharedArrayBuffer(TABLE_BYTES))
  const top = computer.openTop(tree.top)
  table.takeRow(TOP)
  const usual = { readOnly: false, noexec: false, crossMounts: false, owner: OWNER }
  table.mounted({ ...usual, ...asked, mount: computer.mountOf(top) })
  table.set(TOP, { file: top, seen: lookedAt(computer, top), isShut: false })
  return { table, install: (calls) => attach(calls, table, NOBODY_ENDS_IT, computer) }
}
/** What a Worker adds that makes its calls as this thread. */
function attach(calls: WorkerCalls, { buffer }: Table, thread: number, computer: Computer) {
  const table = new InOrder(buffer, calls.kernel)
  const words = thread === NOBODY_ENDS_IT ? new Int32Array(TURN_WORDS) : table.turnAt(thread)
  const turn = new Turn(words)
  const shared = { table, turn, thread }
  const find = () => shared
  if ("fast" in calls) {
    const feature = folderInThread(find, computer)
    feature.tables!(calls.kernel)
    calls.files.lock.onDropped = calls.kernel.mutex.onDropped
    feature.calls!(calls)
  }
  return inThread(find, computer)(calls)
}

/** What a caller of the runtime wants who mounts it at `/host`. */
export const orderOf = (tree: Tree): FolderOrder => ({
  type: MountKind.Host,
  place: "/host",
  isMade: false,
  hostPath: tree.top,
  readOnly: true,
  noexec: false,
  crossMounts: false,
  owner: OWNER,
})
/** What mounts folders for a runtime. `share` gets what its threads would. */
export function foldersWith(
  share: (threads: ForThreads) => void,
  own: Partial<Computer> = {},
): Folders {
  const { kernel } = makeWorld()
  if (kernel.core) pageFolder(kernel, computerWith(own))
  else folderOnPage.tables!(comparisonKernel(kernel))
  const memory = { make: (bytes: number) => new SharedArrayBuffer(bytes) }
  return new Folders(kernel, memory, { share }, computerWith(own))
}
