/** Which connections a Worker and the page still have after a program has opened many. */
import { afterAll, afterEach, expect, test } from "bun:test"
import { BLOCK } from "../../../kernel/abi/calls.ts"
import { append, close, completions, open } from "../../../kernel/graphics/calls.ts"
import { EBADF, ENOTSUP, EPIPE } from "../../../kernel/abi/wire.ts"
import { OTHER, WORKER } from "../world.ts"
import { appWith, CONNECTION_BYTES, NO_CARD, setup } from "./page-half.ts"
import { chooseForFile } from "../scene.ts"

await chooseForFile(afterAll)

const OUT = 4
const AT = 64
const LENGTH = 1024
const FOREVER = -1
const ROUNDS = 5
const PID = 10
/** What the tables answer for a process that no command of the page has started. */
const NO_APP = 0
/** A whole record of a kind that nobody knows. */
const UNKNOWN = new Uint8Array(new Uint32Array([0x7fff, 8]).buffer)
const cleanups: (() => unknown)[] = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
})

/** A page with two Workers, in each of which a thread of one process runs. */
function twoThreads(card?: typeof NO_CARD) {
  const page = setup(3 * CONNECTION_BYTES, cleanups, card)
  page.desk.allow(page.session, appWith(NO_APP).app)
  const [first, second] = [page.workerWith(WORKER), page.workerWith(OTHER)]
  const threads = [first.threadOf(PID), second.threadOf(PID)] as const
  /** How many each Worker keeps. */
  const kept = () =>
    [first, second].map(({ questions }) => questions.connectionsOf(page.imageOf(PID)).size)
  return { ...page, threads, kept }
}
type Thread = ReturnType<typeof twoThreads>["threads"][number]
async function opened({ made, view }: Thread): Promise<number> {
  expect(await made((caller) => open(caller, 0, OUT))).toBe(0)
  return view.getUint32(OUT, true)
}
/** Reads what is left of connection `id`, and answers why it has ended. */
async function ending({ made }: Thread, id: number): Promise<number> {
  for (;;) {
    const result = await made((caller) => completions(caller, id, AT, LENGTH, FOREVER, OUT))
    if (result !== 0) return result
  }
}
/** Makes the display end connection `id`. */
async function broken(thread: Thread, id: number): Promise<void> {
  thread.bytes.set(UNKNOWN, AT)
  expect(await thread.made((caller) => append(caller, id, AT, UNKNOWN.length))).toBe(0)
  expect(await ending(thread, id)).toBe(-EPIPE)
}

test("a program that never closes a broken connection has one at a time", async () => {
  const { threads, kept, counted, clients } = twoThreads()
  const [thread, other] = threads
  let id = await opened(thread)
  const one = counted()
  expect(one).toBeGreaterThan(0)
  for (let round = 0; round < ROUNDS; round++) {
    // So both Workers know it.
    await broken(other, id)
    while (!clients[round]?.signal.aborted) await Bun.sleep(1)
    // Its program can still ask why it has ended, so its memory is there.
    expect([kept(), counted()]).toEqual([[1, 1], one])
    id = await opened(thread)
    expect([kept(), counted()]).toEqual([[1, 0], one])
  }
})

test("a connection that one thread closes is kept by no Worker", async () => {
  const { threads, kept, counted, dropped } = twoThreads()
  const [thread, other] = threads
  const id = await opened(thread)
  other.bytes.set(UNKNOWN, AT)
  await other.made((caller) => append(caller, id, AT, UNKNOWN.length))
  expect(kept()).toEqual([1, 1])
  expect(await other.made((caller) => close(caller, id))).toBe(0)
  while (counted() > 0) await Bun.sleep(1)
  expect(kept()).toEqual([0, 0])
  expect(dropped).toEqual([{ worker: WORKER, pid: PID, image: 0, id }])
})

test("a connection that was closed before its thread knew it isn't kept", async () => {
  const { threads, kept, counted, hold, goOn } = twoThreads()
  const [thread, other] = threads
  thread.view.setUint32(OUT, 99, true)
  // The page has answered, and the display has not.
  hold()
  expect(open(thread.caller, 0, OUT)).toBe(BLOCK)
  expect(await other.made((caller) => close(caller, 1))).toBe(0)
  goOn()
  while (counted() > 0) await Bun.sleep(1)
  expect(await thread.made((caller) => open(caller, 0, OUT))).toBe(-EPIPE)
  expect([kept(), thread.view.getUint32(OUT, true)]).toEqual([[0, 0], 99])
})

test("a program that the display has refused a connection hears that again when it tries again", async () => {
  const { threads, kept, counted } = twoThreads(NO_CARD)
  for (let round = 0; round < ROUNDS; round++)
    expect(await threads[0].made((caller) => open(caller, 0, OUT))).toBe(-ENOTSUP)
  while (counted() > 0) await Bun.sleep(1)
  expect(kept()).toEqual([0, 0])
})

test("a Worker doesn't take the connection of a process's last program for the one of the next", async () => {
  const { threads, kept, counted, execute } = twoThreads()
  const [thread, other] = threads
  const id = await opened(thread)
  const one = counted()
  // The other Worker knows it too.
  await broken(other, id)
  execute(PID)
  other.bytes.set(UNKNOWN, AT)
  expect(await other.made((caller) => append(caller, id, AT, UNKNOWN.length))).toBe(-EBADF)
  // It has the same number.
  expect(await opened(thread)).toBe(id)
  expect(await other.made((caller) => append(caller, id, AT, UNKNOWN.length))).toBe(0)
  expect(await ending(thread, id)).toBe(-EPIPE)
  while (counted() > one) await Bun.sleep(1)
  expect(kept()).toEqual([1, 1])
})
