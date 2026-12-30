/** The report of a hang says on which lists the sleeping threads are, and what the `open` of each FIFO goes by. */
import { afterAll, expect, test } from "bun:test"
import "../../../kernel/core-install.ts"
import { FdFlag } from "../../../kernel/abi/wire.ts"
import { Ended, Program } from "../compare/program.ts"
import { Access, F, P } from "../../../kernel/tables/layout.ts"
import { chooseForFile } from "../scene.ts"
import { whoWaits } from "../who-waits.ts"
import { AT_CWD, makeWorld, newTask, USERS } from "../world.ts"

await chooseForFile(afterAll)

test("a reader of an empty pipe is on its list until somebody writes", () => {
  const world = makeWorld()
  const { kernel } = world
  const reader = newTask(world, USERS[0]!)
  const [from, to] = world.by.pipe(reader)
  const program = new Program(world, false).as(reader)
  const writer = program.fork()
  if (typeof writer === "number") throw new Error(`no writer: ${writer}`)
  const pipe = kernel.fileWord(kernel.file(reader.slot, from), F.Target)
  expect(whoWaits(kernel)).toEqual([])
  expect(program.read(from, 1)).toBe(Ended.WAITS)
  expect(whoWaits(kernel)).toEqual([
    `${reader.slot} on the list for bytes: pipe ${pipe}, readers 1, writers 1, head 0, tail 0`,
  ])
  const wake = kernel.proc(reader.slot, P.Wake)
  expect(world.by.write(writer, to, Uint8Array.of(42))).toBe(1)
  expect(whoWaits(kernel)).toEqual([])
  expect(kernel.proc(reader.slot, P.Wake)).not.toBe(wake)
  expect(program.read(from, 1)).toBe(0)
  expect(program.moved()).toEqual(Uint8Array.of(42))
})

const PATH = "/open/fifo"
/** Opens a new FIFO without waiting. */
function newFifo() {
  const world = makeWorld()
  const [by] = world.tasks
  expect(world.root.mkfifo(PATH, 0o666)).toBe(0)
  const name = `FIFO 0 of inode row ${world.rowOf(PATH)} is open`
  const open = (access: number): number =>
    world.by.open(by!, AT_CWD, PATH, true, 0, access, FdFlag.NONBLOCK, 0)
  return { world, name, open, close: (fd: number) => world.by.close(by!, fd) }
}
test("the line of an open FIFO says whether anybody has come to its other end", () => {
  const { world, name, open, close } = newFifo()
  expect(open(Access.Read)).toBeGreaterThanOrEqual(0)
  expect(whoWaits(world.kernel)).toEqual([
    `${name}, Read: saved threshold 0, opens now 0, nobody has come to the other end`,
  ])
  const writer = open(Access.Write)
  expect(writer).toBeGreaterThanOrEqual(0)
  const reads = `${name}, Read: saved threshold 0, opens now 1, the condition to go on is met`
  expect(whoWaits(world.kernel)).toEqual([
    reads,
    // It finds the reader there, so it has saved one less than the reader's one open.
    `${name}, Write: saved threshold 0, opens now 1, the condition to go on is met`,
  ])
  expect(close(writer)).toBe(0)
  expect(whoWaits(world.kernel)).toEqual([reads])
})

test("one who opens both ends of a FIFO has met itself", () => {
  const { world, name, open } = newFifo()
  expect(open(Access.Read | Access.Write)).toBeGreaterThanOrEqual(0)
  expect(whoWaits(world.kernel)).toEqual([
    `${name}, Both: saved threshold -1, opens now 1, the condition to go on is met`,
  ])
})
