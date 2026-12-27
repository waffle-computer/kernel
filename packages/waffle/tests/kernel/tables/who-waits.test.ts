/** The report of a hang says on which lists the sleeping threads are, and whether anybody has come to a FIFO. */
import { afterAll, expect, test } from "bun:test"
import "../../../kernel/core-install.ts"
import { FdFlag } from "../../../kernel/abi/wire.ts"
import { Access, P, WOULD_BLOCK } from "../core.ts"
import { chooseForFile } from "../scene.ts"
import { whoWaits } from "../who-waits.ts"
import { AT_CWD, makeWorld, newTask, USERS } from "../world.ts"

await chooseForFile(afterAll)

test("a reader of an empty pipe is on its list until somebody writes", () => {
  const world = makeWorld()
  const { kernel } = world
  const [reader, writer] = [newTask(world, USERS[0]!), newTask(world, USERS[0]!)]
  expect(whoWaits(kernel)).toEqual([])
  const pipe = kernel.newPipe()
  expect(kernel.readPipe(reader.slot, pipe, false, new Uint8Array(1))).toBe(WOULD_BLOCK)
  expect(whoWaits(kernel)).toEqual([
    `${reader.slot} on the list for bytes: pipe ${pipe}, readers 1, writers 1, head 0, tail 0`,
  ])
  const wake = kernel.proc(reader.slot, P.Wake)
  expect(kernel.writePipe(writer.slot, pipe, false, new Uint8Array(1))).toBe(1)
  expect(whoWaits(kernel)).toEqual([])
  expect(kernel.proc(reader.slot, P.Wake)).not.toBe(wake)
})

test("an open FIFO says whether anybody has had its other end open", () => {
  const FIFO = "/open/fifo"
  const world = makeWorld()
  const [by] = world.tasks
  expect(world.root.mkfifo(FIFO, 0o666)).toBe(0)
  const open = (access: Access): number =>
    world.by.open(by!, AT_CWD, FIFO, true, 0, access, FdFlag.NONBLOCK, 0)
  const name = `FIFO 0 of inode row ${world.root.look(FIFO).ino}`
  expect(open(Access.Read)).toBeGreaterThanOrEqual(0)
  expect(whoWaits(world.kernel)).toEqual([
    `${name} is open, Read: nobody has had the other end open, its count was 0 and is 0`,
  ])
  const writer = open(Access.Write)
  expect(world.by.close(by!, writer)).toBe(0)
  expect(whoWaits(world.kernel)).toEqual([
    `${name} is open, Read: somebody has had the other end open, its count was 0 and is 1`,
  ])
})
