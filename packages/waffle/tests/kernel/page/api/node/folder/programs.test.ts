/** Which contents a program's file in a folder of the computer has, when somebody writes to it at a bad moment. */
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test"
import { renameSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { EIO, ETXTBSY } from "../../../../../../kernel/abi/wire.ts"
import { computer, type Seen } from "../../../../../../kernel/node/folder/computer.ts"
import { programsIn } from "../../../../../../kernel/node/folder/install.ts"
import type { Contents } from "../../../../../../kernel/worker/program-file.ts"
import { FOLDER } from "../../../../core/outside.ts"
import { ProgramFiles } from "../../../../../../kernel/core.ts"
import { Unfinished } from "../../../../../../kernel/worker/task/unfinished.ts"
import { chooseForFile } from "../../../../scene.ts"
import { makeWorld, type World } from "../../../../world.ts"
import { mountIn } from "./in-world.ts"
import { openIn, Tree } from "./tree.ts"

await chooseForFile(afterAll)
const RUNS = { mode: 0o755 }
/** Long ago, so that nobody can have written to the file unseen since. */
const OLD_NS = 1_600_000_000n * 1_000_000_000n
let tree: Tree
let world: World
/** What the computer says of when files have changed. */
let changed: (seen: Seen) => bigint
/** So many looks from now, the computer can't say what a file is. */
let failsIn: number
let search: () => Contents | number
function find(): Contents {
  const found = search()
  if (typeof found === "number") throw new Error(`no program: ${found}`)
  return found
}

beforeEach(() => {
  tree = new Tree()
  writeFileSync(tree.at("tool"), "old", RUNS)
  changed = () => OLD_NS
  failsIn = 0
  world = makeWorld()
  mountIn([world], tree, {
    look(file) {
      if (--failsIn === 0) return -EIO
      const seen = computer.look(file)
      return typeof seen === "number" ? seen : { ...seen, ctimeNs: changed(seen) }
    },
  })
  const elsewhere = programsIn(world.calls)
  const { proc } = world.seat
  const { core } = world.kernel
  const files = core ? undefined : new ProgramFiles(world.calls)
  function look(path: string): number {
    const by = new Unfinished(proc.slot)
    const found = core ? core.findProgram(proc.slot, path, by) : files!.find(proc, path, by)
    if (typeof found === "number") return found
    throw new Error(`${path} is in the store`)
  }
  search = () => elsewhere.find(proc.slot, `${FOLDER}/tool`, look)
})
afterEach(() => tree.remove())

test("a program that the computer can't look at isn't started, and isn't left open", () => {
  find().close()
  const before = openIn(tree)
  let looks = 0
  let found: Contents | number
  do {
    failsIn = ++looks
    found = search()
    if (typeof found === "number") expect([found, openIn(tree)]).toEqual([-EIO, before])
  } while (typeof found === "number")
  found.close()
  expect(looks).toBeGreaterThan(2)
})
test("a thread keeps only the last program that it was about to start", () => {
  const { kernel, seat } = world
  const { slot } = seat.proc
  const before = openIn(tree)
  for (const program of [find(), find()]) {
    expect(program.keep(slot)).toBe(0)
    program.close()
  }
  expect(openIn(tree)).toEqual(before.concat(tree.at("tool")))
  if (kernel.core) expect(kernel.core.releaseFiles(slot)).toBe(true)
  else kernel.releaseFiles(slot)
  expect(openIn(tree)).toEqual(before)
})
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
