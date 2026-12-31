/** Which program the page gives a connection to the graphics card, and when its memory is free again. No program runs. */
import { setProcessWord } from "../processes.ts"
import { afterAll, afterEach, expect, test } from "bun:test"
import { EBADF, EMFILE, ENODEV, ENOMEM, EPIPE } from "../../../kernel/abi/wire.ts"
import { type Answer, type Link, Tell } from "../../../kernel/graphics/messages.ts"
import { collectGarbage } from "../../collect-garbage.ts"
import { mockDomEnvironment } from "../../fixtures/display/mock-display.ts"
import { P } from "../../../kernel/tables/layout.ts"
import { OTHER } from "../world.ts"
import { APP, appWith, CONNECTION_BYTES, pageWith, setup as setupWith } from "./page-half.ts"
import { chooseForFile } from "../scene.ts"

await chooseForFile(afterAll)

const MANY = 10
const COLLECT_MS = 3000
const cleanups: (() => unknown)[] = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
})
const setup = (budget: number) => setupWith(budget, cleanups)
/** The collector reads the stack conservatively, so a stale slot may keep one of them. */
async function expectCollected(all: readonly WeakRef<object>[]): Promise<void> {
  const kept = (): number => all.filter((one) => one.deref() !== undefined).length
  await collectGarbage(() => kept() <= 1, COLLECT_MS)
  expect(kept()).toBeLessThanOrEqual(1)
}
const isLink = (answer: Answer): answer is Link => typeof answer === "object"

test("a program for whose connection there is no memory hears so, and gets one when another has ended", async () => {
  const { open, end, counted } = setup(CONNECTION_BYTES)
  expect(isLink(open(10))).toBe(true)
  const before = counted()
  expect(open(11)).toBe(-ENOMEM)
  expect(open(11)).toBe(-ENOMEM)
  // What was made for the refused one is given back.
  expect(counted()).toBe(before)
  end(10)
  while (counted() > 0) await Bun.sleep(1)
  expect(isLink(open(11))).toBe(true)
  expect(counted()).toBe(before)
})

test("a process has one connection at a time, and a number that it never had is none", () => {
  const { open, find, close } = setup(3 * CONNECTION_BYTES)
  const link = open(10)
  expect(isLink(link)).toBe(true)
  expect(open(10)).toBe(-EMFILE)
  expect(find(10, 1)).toBe(link)
  expect([find(10, 0), find(10, 2), find(11, 1)]).toEqual([-EBADF, -EBADF, -EBADF])
  close(10, 1)
  expect(find(10, 1)).toBe(-EPIPE)
  expect(isLink(open(10))).toBe(true)
})

test("only what a program with a live session has started gets a connection", async () => {
  const { session, open, counted, over } = setup(CONNECTION_BYTES)
  expect(open(10, APP + 1)).toBe(-ENODEV)
  session.revoke()
  expect(open(10)).toBe(-EPIPE)
  expect(counted()).toBe(0)
  over.resolve(0)
  await over.promise
  expect(open(10)).toBe(-ENODEV)
})

test("the end of the display ends every session", async () => {
  const { desk, owner, open, counted } = setup(3 * CONNECTION_BYTES)
  const other = appWith(APP + 1).app
  desk.allow(
    owner.display.createGraphicsSession(() => {}),
    other,
  )
  expect([open(10), open(11, other.pid)].map(isLink)).toEqual([true, true])
  const before = counted()
  const isOver = owner.dispose()
  expect([open(12), open(13, other.pid)]).toEqual([-EPIPE, -EPIPE])
  expect(counted()).toBeLessThanOrEqual(before)
  await isOver
})

test("a display that goes on keeps no session that was dropped or whose program has ended", async () => {
  const { desk, owner, open, end, counted } = setup(CONNECTION_BYTES)
  const sessions: WeakRef<object>[] = []
  for (let pid = 100; pid < 100 + MANY; pid++) {
    const session = owner.display.createGraphicsSession(() => {})
    sessions.push(new WeakRef(session))
    if (pid % 2) continue
    const { app, over } = appWith(pid)
    desk.allow(session, app)
    expect(isLink(open(pid, pid))).toBe(true)
    end(pid)
    while (counted() > 0) await Bun.sleep(1)
    over.resolve(0)
    await over.promise
  }
  await expectCollected(sessions)
})

test("a page can be freed while a program still has its graphics session", async () => {
  mockDomEnvironment(cleanups)
  const displays = Array.from({ length: MANY }, () => {
    const { desk, owner } = pageWith(CONNECTION_BYTES)
    desk.allow(
      owner.display.createGraphicsSession(() => {}),
      appWith(APP).app,
    )
    return new WeakRef(owner.display)
  })
  await expectCollected(displays)
})

test("the end of a runtime frees the memory of programs that it has killed", async () => {
  const { desk, owner, open, counted } = setup(CONNECTION_BYTES)
  expect(isLink(open(10))).toBe(true)
  desk.end()
  await owner.dispose()
  expect(counted()).toBe(0)
  expect(open(10)).toBe(-EPIPE)
})

test("a question that comes after its program has gone opens nothing", () => {
  const { kernel, desk, question, execute, end, counted } = setup(CONNECTION_BYTES)
  const late = question(10)
  execute(10)
  expect(desk.answer(late)).toBe(-EPIPE)
  const next = question(10)
  // Its row is another process's now.
  setProcessWord(kernel, next.slot, P.Pid, 11)
  expect(desk.answer(next)).toBe(-EPIPE)
  setProcessWord(kernel, next.slot, P.Pid, 10)
  end(10)
  expect(desk.answer(next)).toBe(-EPIPE)
  expect(counted()).toBe(0)
})

test("the next program of a process opens a connection at once, and nothing of the last one is its own", async () => {
  const { open, find, desk, imageOf, beganOf, execute, clients, counted } = setup(
    3 * CONNECTION_BYTES,
  )
  const first = open(10)
  const one = counted()
  while (clients.length < 1) await Bun.sleep(1)
  const before = imageOf(10)
  execute(10)
  // It has opened none so far, whatever the page still keeps of the last one.
  expect(find(10, 1)).toBe(-EBADF)
  const second = open(10)
  expect([isLink(second), second === first]).toEqual([true, false])
  // What a Worker says of the last one comes late, and has the same number.
  desk.hear({ kind: Tell.Close, ...before, began: beganOf(10), id: 1, worker: OTHER })
  expect(find(10, 1)).toBe(second)
  while (counted() > one || clients.length < 2) await Bun.sleep(1)
  expect(clients.map(({ pid, generation }) => [pid, generation])).toEqual([
    [10, 0],
    [10, 1],
  ])
  expect(clients.map(({ signal }) => signal.aborted)).toEqual([true, false])
})

test("the page sees by itself that a program with a connection has made room for another one", async () => {
  const { open, execute, look, counted, clients } = setup(CONNECTION_BYTES)
  expect(isLink(open(10))).toBe(true)
  while (clients.length === 0) await Bun.sleep(1)
  look()
  expect(clients[0]!.signal.aborted).toBe(false)
  execute(10)
  look()
  while (counted() > 0) await Bun.sleep(1)
  expect(clients[0]!.signal.aborted).toBe(true)
})
