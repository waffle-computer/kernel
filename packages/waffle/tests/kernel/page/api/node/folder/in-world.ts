/** The folder of a tree in the tables of a test, without a runtime or threads. */
import type { Feature } from "../../../../../../kernel/feature.ts"
import type { Computer } from "../../../../../../kernel/node/folder/computer.ts"
import { Folders } from "../../../../../../kernel/node/folder/folders.ts"
import type { ForThreads } from "../../../../../../kernel/node/folder/for-threads.ts"
import {
  folderInThread,
  folderOnPage,
  programsIn,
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
import { holderOf } from "../../../../lock-keeper.ts"
import type { Kernel } from "../../../../core.ts"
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
    private readonly kernel: Kernel,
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
  const { table, inThread } = folderOf(tree, own, asked)
  for (const world of worlds) addTo(world, inThread(world.kernel))
  return table
}
/** Another Worker, which makes its calls as this thread, so that it can be ended. */
export function joins(
  world: World,
  table: Table,
  thread: number,
  own: Partial<Computer> = {},
): void {
  addTo(world, featureOf(world.kernel, table, thread, computerWith(own)))
}
/** A runtime has all of this before its first program. A world has made its first files by now, so what it does next is a new one. */
function addTo(world: World, feature: Feature): void {
  add(world, feature)
  world.by.beginAnew()
}
function add({ kernel, calls }: Pick<World, "kernel" | "calls">, feature: Feature): void {
  feature.tables!(kernel)
  // A runtime adds all tables before the first calls, and those give the file store what the kernel does after its lock.
  calls.files.lock.onDropped = kernel.mutex.onDropped
  feature.calls!(calls)
}
/** Lets a Worker of a test start the programs in the tree. Several Workers can have it together. `mountOutside` mounts it for all. */
export function programsOf(tree: Tree): NonNullable<HostOptions["elsewhere"]> {
  const { inThread } = folderOf(tree)
  return (own) => {
    if (!("fast" in own)) throw new Error("expected a comparison fixture")
    add({ kernel: own.kernel, calls: own }, inThread(own.kernel))
    return programsIn(own)
  }
}
/** Its table, which all share, and what each Worker adds for it. */
function folderOf(
  tree: Tree,
  own: Partial<Computer> = {},
  asked: Partial<MountedAs> = {},
): { readonly table: Table; readonly inThread: (kernel: Kernel) => Feature } {
  const computer = computerWith(own)
  const table = new Table(new SharedArrayBuffer(TABLE_BYTES))
  const top = computer.openTop(tree.top)
  table.takeRow(TOP)
  const usual = { readOnly: false, noexec: false, crossMounts: false, owner: OWNER }
  table.mounted({ ...usual, ...asked, mount: computer.mountOf(top) })
  table.set(TOP, { file: top, seen: lookedAt(computer, top), isShut: false })
  return { table, inThread: (kernel) => featureOf(kernel, table, NOBODY_ENDS_IT, computer) }
}
/** What a Worker adds that makes its calls as this thread. */
function featureOf(kernel: Kernel, { buffer }: Table, thread: number, computer: Computer): Feature {
  const table = new InOrder(buffer, kernel)
  const words = thread === NOBODY_ENDS_IT ? new Int32Array(TURN_WORDS) : table.turnAt(thread)
  const turn = new Turn(words)
  return folderInThread(() => ({ table, turn, thread }), computer)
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
  folderOnPage.tables!(kernel)
  const memory = { make: (bytes: number) => new SharedArrayBuffer(bytes) }
  return new Folders(kernel, memory, { share }, computerWith(own))
}
