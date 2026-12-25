/** Which contents a program's file in a folder of the computer has, when somebody writes to it at a bad moment. */
import { afterEach, beforeEach, expect, test } from "bun:test"
import { renameSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { ETXTBSY } from "../../../../../../kernel/abi/wire.ts"
import { computer, type Seen } from "../../../../../../kernel/node/folder/computer.ts"
import { folderInThread } from "../../../../../../kernel/node/folder/install.ts"
import { programsIn } from "../../../../../../kernel/node/folder/programs.ts"
import { Table, TABLE_BYTES, TOP } from "../../../../../../kernel/node/folder/table.ts"
import { Turn, TURN_WORDS } from "../../../../../../kernel/node/folder/turn.ts"
import type { Contents, ProgramsElsewhere } from "../../../../../../kernel/worker/program-file.ts"
import { FOLDER, mountOutside } from "../../../../core/outside.ts"
import { ROOT_INO } from "../../../../core.ts"
import { makeWorld } from "../../../../world.ts"
import { computerWith, Tree } from "./tree.ts"

const RUNS = { mode: 0o755 }
const OWNER = { uid: 0, gid: 0 }
/** Long ago, so that nobody can have written to the file unseen since. */
const OLD_NS = 1_600_000_000n * 1_000_000_000n
let tree: Tree
/** What the computer says of when files have changed. */
let changed: (seen: Seen) => bigint
let find: () => Contents

beforeEach(() => {
  tree = new Tree()
  writeFileSync(tree.at("tool"), "old", RUNS)
  changed = () => OLD_NS
  const world = makeWorld()
  mountOutside(world.files)
  const elsewhere = folderIn(world)
  const { slot } = world.seat.proc
  const look = (path: string): number => world.files.find(ROOT_INO, path, true)
  find = () => {
    const found = elsewhere.find(slot, `${FOLDER}/tool`, look)
    if (typeof found === "number") throw new Error(`no program: ${found}`)
    return found
  }
})
afterEach(() => tree.remove())

function folderIn({ calls, kernel }: ReturnType<typeof makeWorld>): ProgramsElsewhere {
  const own = computerWith({
    look(file) {
      const seen = computer.look(file)
      return typeof seen === "number" ? seen : { ...seen, ctimeNs: changed(seen) }
    },
  })
  const table = new Table(new SharedArrayBuffer(TABLE_BYTES))
  const top = own.openTop(tree.top)
  table.takeRow(TOP)
  const how = { readOnly: true, noexec: false, crossMounts: false, owner: OWNER }
  table.mounted({ ...how, mount: own.mountOf(top) })
  table.set(TOP, top, false)
  const turn = new Turn(new Int32Array(TURN_WORDS))
  const { tables, calls: add } = folderInThread(() => ({ table, turn, thread: 0 }), own)
  tables!(kernel)
  add!(calls)
  return programsIn(calls)
}

test("a program that was written to while it was read isn't started", () => {
  const program = find()
  expect(program.check()).toBe(0)
  utimesSync(tree.at("tool"), 1, 1)
  expect(program.check()).toBe(-ETXTBSY)
})
test("a program is the same after its file got another name or was deleted", () => {
  const program = find()
  renameSync(tree.at("tool"), tree.at("other"))
  rmSync(tree.at("other"))
  changed = () => OLD_NS + 1n
  expect(program.check()).toBe(0)
})
test("the same contents are compiled once, unless they have just been written", () => {
  expect(find().key).toBe(find().key)
  // Somebody can write again in the same moment, and the computer then tells the same time of both.
  const now = BigInt(Date.now()) * 1_000_000n
  changed = () => now
  expect(find().key).not.toBe(find().key)
})
test("other contents are another program, also with the same length and date", () => {
  utimesSync(tree.at("tool"), 1, 1)
  const { key } = find()
  writeFileSync(tree.at("tool"), "new")
  utimesSync(tree.at("tool"), 1, 1)
  changed = () => OLD_NS + 1n
  expect(find().key).not.toBe(key)
})
