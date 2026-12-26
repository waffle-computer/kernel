/** The folder of a tree in the tables of a test, without a runtime or threads. */
import type { Feature } from "../../../../../../kernel/feature.ts"
import type { Computer } from "../../../../../../kernel/node/folder/computer.ts"
import { Folders } from "../../../../../../kernel/node/folder/folders.ts"
import type { ForThreads } from "../../../../../../kernel/node/folder/for-threads.ts"
import { folderInThread, folderOnPage } from "../../../../../../kernel/node/folder/install.ts"
import { programsIn } from "../../../../../../kernel/node/folder/programs.ts"
import { Table, TABLE_BYTES, TOP } from "../../../../../../kernel/node/folder/table.ts"
import { Turn, TURN_WORDS } from "../../../../../../kernel/node/folder/turn.ts"
import { type FolderOrder, MountKind } from "../../../../../../kernel/page/api/mounts/options.ts"
import type { HostOptions } from "../../../../../../kernel/worker/options.ts"
import { mountOutside } from "../../../../core/outside.ts"
import { makeWorld, type World } from "../../../../world.ts"
import { computerWith, type Tree } from "./tree.ts"

const OWNER = { uid: 0, gid: 0 }

/** Mounts it at `FOLDER` for these Workers of one system. `own` are the calls to the computer that the test answers itself. */
export function mountIn(
  [first, ...others]: readonly [World, ...World[]],
  tree: Tree,
  own: Partial<Computer>,
): void {
  mountOutside(first.files)
  const make = folderOf(tree, own)
  for (const { kernel, calls } of [first, ...others]) {
    const feature = make()
    feature.tables!(kernel)
    feature.calls!(calls)
  }
}
/** Lets a Worker of a test start the programs in the tree. Several Workers can have it together. `mountOutside` mounts it for all. */
export function programsOf(tree: Tree): NonNullable<HostOptions["elsewhere"]> {
  const make = folderOf(tree)
  return (own) => {
    const { tables, calls } = make()
    tables!(own.kernel)
    calls!(own)
    return programsIn(own)
  }
}
/** Answers what each Worker adds for it. */
function folderOf(tree: Tree, own: Partial<Computer> = {}): () => Feature {
  const computer = computerWith(own)
  const table = new Table(new SharedArrayBuffer(TABLE_BYTES))
  const top = computer.openTop(tree.top)
  table.takeRow(TOP)
  const how = { readOnly: true, noexec: false, crossMounts: false, owner: OWNER }
  table.mounted({ ...how, mount: computer.mountOf(top) })
  table.set(TOP, top, false)
  return () => {
    const turn = new Turn(new Int32Array(TURN_WORDS))
    return folderInThread(() => ({ table, turn, thread: 0 }), computer)
  }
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
