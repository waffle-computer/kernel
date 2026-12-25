/** Which program the page gives a connection to the graphics card, and when its memory is free again. No program runs. */
import { afterEach, expect, test } from "bun:test"
import { EBADF, EMFILE, ENODEV, ENOMEM, EPIPE } from "../../../kernel/abi/wire.ts"
import { type Answer, type Link, Tell } from "../../../kernel/graphics/messages.ts"
import { collectGarbage } from "../../collect-garbage.ts"
import { mockDomEnvironment } from "../../fixtures/display/mock-display.ts"
import { P, ProcState } from "../core.ts"
import { OTHER } from "../world.ts"
import { APP, appWith, CONNECTION_BYTES, pageWith, setup as setupWith } from "./page-half.ts"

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

test("a question of a thread whose program is gone opens nothing", async () => {
  const { kernel, slot, desk, question, end, counted } = setup(CONNECTION_BYTES)
  const pid = kernel.proc(slot, P.Pid)
  const late = question(pid)
  expect(isLink(desk.answer(late))).toBe(true)
  // Another Worker starts the next program. What the last one has asked comes after that.
  desk.hear({ kind: Tell.Replaced, pid })
  kernel.setProc(slot, P.Worker, OTHER)
  while (counted() > 0) await Bun.sleep(1)
  expect(desk.answer(late)).toBe(-EPIPE)
  // Its row is another thread's now, or nobody's.
  expect(desk.answer({ ...late, worker: OTHER, thread: late.thread + 1 })).toBe(-EPIPE)
  kernel.setProc(slot, P.State, ProcState.Free)
  expect(desk.answer({ ...late, worker: OTHER })).toBe(-EPIPE)
  kernel.setProc(slot, P.State, ProcState.Running)
  end(pid)
  expect(counted()).toBe(0)
  expect(isLink(desk.answer({ ...late, worker: OTHER }))).toBe(true)
})
