/** The folder of a tree in the tables of a test, without programs or threads. */
import type { Computer } from "../../../../../../kernel/node/folder/computer.ts"
import { folderInThread } from "../../../../../../kernel/node/folder/install.ts"
import { Table, TABLE_BYTES, TOP } from "../../../../../../kernel/node/folder/table.ts"
import { Turn, TURN_WORDS } from "../../../../../../kernel/node/folder/turn.ts"
import { mountOutside } from "../../../../core/outside.ts"
import type { World } from "../../../../world.ts"
import { computerWith, type Tree } from "./tree.ts"

const OWNER = { uid: 0, gid: 0 }

/** Mounts it at `FOLDER`. `own` are the calls to the computer that the test answers itself. */
export function mountIn(world: World, tree: Tree, own: Partial<Computer>): void {
  mountOutside(world.files)
  const computer = computerWith(own)
  const table = new Table(new SharedArrayBuffer(TABLE_BYTES))
  const top = computer.openTop(tree.top)
  table.takeRow(TOP)
  const how = { readOnly: true, noexec: false, crossMounts: false, owner: OWNER }
  table.mounted({ ...how, mount: computer.mountOf(top) })
  table.set(TOP, top, false)
  const turn = new Turn(new Int32Array(TURN_WORDS))
  const { tables, calls } = folderInThread(() => ({ table, turn, thread: 0 }), computer)
  tables!(world.kernel)
  calls!(world.calls)
}
