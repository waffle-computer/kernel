import { expect, test } from "bun:test"
import { FakeLocks } from "../../../tools/waffle-sim/origin/locks.ts"
import { OriginTaskKind } from "../../../tools/waffle-sim/origin/tasks.ts"
import { HeldTasks } from "./fixtures/held-tasks.ts"

const NAME = "lock"

/** Request `name` and hold it, once granted, until `release()`. */
function hold(locks: FakeLocks, options: { mode?: LockMode; signal?: AbortSignal }, name = NAME) {
  const held = Promise.withResolvers<void>()
  const granted = Promise.withResolvers<void>()
  const done = locks.request(name, options, () => {
    granted.resolve()
    return held.promise
  })
  return { granted: granted.promise, done, release: held.resolve }
}

async function modes(locks: FakeLocks) {
  const { held, pending } = await locks.query()
  return { held: held.map(({ mode }) => mode), pending: pending.map(({ mode }) => mode) }
}

test("shared requests queued behind an exclusive holder are granted together, as shared", async () => {
  const locks = new FakeLocks()
  const first = hold(locks, { mode: "exclusive" })
  const shared = [hold(locks, { mode: "shared" }), hold(locks, { mode: "shared" })]
  const last = hold(locks, { mode: "exclusive" })
  expect(await modes(locks)).toEqual({
    held: ["exclusive"],
    pending: ["shared", "shared", "exclusive"],
  })
  first.release()
  await Promise.all(shared.map(({ granted }) => granted))
  expect(await modes(locks)).toEqual({ held: ["shared", "shared"], pending: ["exclusive"] })
  for (const { release } of shared) release()
  await last.granted
  expect(await modes(locks)).toEqual({ held: ["exclusive"], pending: [] })
})

test("a shared request waits behind an exclusive one that waits for shared holders", async () => {
  const locks = new FakeLocks()
  const reader = hold(locks, { mode: "shared" })
  await reader.granted
  const withdraw = new AbortController()
  const writer = hold(locks, { mode: "exclusive", signal: withdraw.signal })
  const late = hold(locks, { mode: "shared" })
  expect(
    await locks.request(NAME, { mode: "shared", ifAvailable: true }, (lock) => lock),
  ).toBeNull()
  expect(await modes(locks)).toEqual({ held: ["shared"], pending: ["exclusive", "shared"] })
  const reason = new Error("no longer wanted")
  withdraw.abort(reason)
  await expect(writer.done).rejects.toBe(reason)
  await late.granted
  expect(await modes(locks)).toEqual({ held: ["shared", "shared"], pending: [] })
  expect(locks.abandoned).toEqual([NAME])
})

test("whenFree waits for shared holders too", async () => {
  const locks = new FakeLocks()
  const gate = Promise.withResolvers<void>()
  const holding = locks.request(
    "shared-lock",
    { mode: "shared", ifAvailable: true },
    () => gate.promise,
  )
  const free = locks.whenFree("shared-lock")
  expect(Bun.peek.status(free)).toBe("pending")
  gate.resolve()
  await holding
  await free
  expect(Bun.peek.status(locks.whenFree("shared-lock"))).toBe("fulfilled")
})

/** Ask for `NAME` as `client` and hold it, once granted, until `release()`. */
function holdAs(locks: FakeLocks, client: string, options: LockOptions = {}) {
  const held = Promise.withResolvers<void>()
  const grants: string[] = []
  const done = locks.manager(client).request(NAME, options, () => {
    grants.push(client)
    return held.promise
  })
  return { grants, done, release: held.resolve }
}

const outcome = (promise: Promise<unknown>) =>
  promise.then(
    () => "resolved",
    (error: unknown) => error,
  )

test("exclusive requests are granted one at a time, in the order they were made", async () => {
  const locks = new FakeLocks()
  const order: string[] = []
  const clients = ["a", "b", "c", "d"]
  const requests = clients.map((client) =>
    locks.manager(client).request(NAME, {}, async () => {
      order.push(client)
      expect(locks.holder(NAME)).toBe(client)
      await Promise.resolve()
    }),
  )
  expect(locks.queued(NAME)).toEqual(["b", "c", "d"])
  await Promise.all(requests)
  expect(order).toEqual(clients)
  expect(locks.requested).toEqual([NAME, NAME, NAME, NAME])
})

test("a client's exit drops its queued requests, frees its holds and answers it no more", async () => {
  const locks = new FakeLocks()
  const gone = holdAs(locks, "gone")
  const goneToo = holdAs(locks, "gone")
  const next = holdAs(locks, "next")
  await Promise.resolve()
  expect(gone.grants).toEqual(["gone"])
  const settled: string[] = []
  for (const { done } of [gone, goneToo])
    void done.finally(() => settled.push("gone")).catch(() => {})
  locks.exit("gone")
  expect(locks.entries("gone")).toBe(0)
  expect(locks.holder(NAME)).toBe("next")
  const late = holdAs(locks, "gone")
  next.release()
  await next.done
  expect(late.grants).toEqual([])
  expect(goneToo.grants).toEqual([])
  expect(settled).toEqual([])
  expect(locks.held(NAME)).toBe(false)
})

test("a suspended page loses its locks at once and hears of it only when it resumes", async () => {
  const locks = new FakeLocks()
  const page = holdAs(locks, "page")
  const queued = holdAs(locks, "page")
  const other = holdAs(locks, "other")
  await Promise.resolve()
  const heard: unknown[] = []
  for (const { done } of [page, queued]) void outcome(done).then((error) => heard.push(error))
  const resume = locks.suspend("page")
  expect(locks.holder(NAME)).toBe("other")
  other.release()
  await other.done
  expect(heard).toEqual([])
  resume()
  for (const error of [await outcome(page.done), await outcome(queued.done)])
    expect(error).toMatchObject({ name: "AbortError" })
  expect(heard).toHaveLength(2)
  // The page lives on and may ask again.
  const again = holdAs(locks, "page")
  await Promise.resolve()
  expect(again.grants).toEqual(["page"])
})

test("one client's manager reports every client's locks, by client", async () => {
  const locks = new FakeLocks()
  holdAs(locks, "a", { mode: "shared" })
  holdAs(locks, "b", { mode: "shared" })
  holdAs(locks, "c")
  const snapshot = await locks.manager("c").query()
  expect(snapshot.held).toEqual([
    { name: NAME, mode: "shared", clientId: "a" },
    { name: NAME, mode: "shared", clientId: "b" },
  ])
  expect(snapshot.pending).toEqual([{ name: NAME, mode: "exclusive", clientId: "c" }])
})

test("a request rejects with its signal's own reason, aborted before or while queued", async () => {
  const locks = new FakeLocks()
  const holder = holdAs(locks, "holder")
  const early = new AbortController()
  const reason = { why: "not wanted" }
  early.abort(reason)
  expect(await outcome(holdAs(locks, "early", { signal: early.signal }).done)).toBe(reason)
  expect(locks.queued(NAME)).toEqual([])
  expect(locks.abandoned).toEqual([])

  const late = new AbortController()
  const waiting = holdAs(locks, "late", { signal: late.signal })
  expect(locks.queued(NAME)).toEqual(["late"])
  late.abort(reason)
  expect(await outcome(waiting.done)).toBe(reason)
  expect(locks.queued(NAME)).toEqual([])
  expect(locks.abandoned).toEqual([NAME])
  holder.release()
  await holder.done
  expect(waiting.grants).toEqual([])
})

test("a granted lock is held while its callback still waits for its task", async () => {
  const tasks = new HeldTasks()
  const locks = new FakeLocks(tasks)
  const first = holdAs(locks, "first")
  const second = holdAs(locks, "second")
  const refused = locks.manager("probe").request(NAME, { ifAvailable: true }, (lock) => lock)
  expect(first.grants).toEqual([])
  expect(locks.holder(NAME)).toBe("first")
  expect((await locks.query()).held.map(({ clientId }) => clientId)).toEqual(["first"])
  expect(tasks.waiting.map(({ client, why }) => [client, why])).toEqual([
    ["first", OriginTaskKind.Grant],
    ["probe", OriginTaskKind.Grant],
  ])
  tasks.run("probe")
  expect(await refused).toBeNull()
  tasks.run("first")
  expect(first.grants).toEqual(["first"])
  first.release()
  await first.done
  // The successor holds the lock already, though nothing has told it yet.
  expect(locks.holder(NAME)).toBe("second")
  expect(second.grants).toEqual([])
  tasks.run("second")
  expect(second.grants).toEqual(["second"])
})

test("a grant whose signal aborts or whose client exits before its callback is given back", async () => {
  const tasks = new HeldTasks()
  const locks = new FakeLocks(tasks)
  const abort = new AbortController()
  const aborted = holdAs(locks, "aborted", { signal: abort.signal })
  const exiting = holdAs(locks, "exiting")
  const last = holdAs(locks, "last")
  const reason = new Error("too late")
  abort.abort(reason)
  expect(await outcome(aborted.done)).toBe(reason)
  // It was granted, so it did not leave a queue, and its lock stays reserved until its task runs.
  expect(locks.abandoned).toEqual([])
  expect(locks.holder(NAME)).toBe("aborted")
  expect(locks.queued(NAME)).toEqual(["exiting", "last"])
  tasks.run("aborted")
  expect(locks.holder(NAME)).toBe("exiting")
  locks.exit("exiting")
  expect(locks.holder(NAME)).toBe("last")
  while (tasks.waiting.length > 0) tasks.run(tasks.clients[0]!)
  expect([aborted, exiting, last].map(({ grants }) => grants)).toEqual([[], [], ["last"]])
})

test.each([
  ["ifAvailable with signal", { ifAvailable: true, signal: new AbortController().signal }],
  ["ifAvailable with an aborted signal", { ifAvailable: true, signal: AbortSignal.abort() }],
  ["steal with signal", { steal: true, signal: new AbortController().signal }],
  ["steal with ifAvailable", { steal: true, ifAvailable: true }],
  ["steal of a shared lock", { steal: true, mode: "shared" }],
] satisfies [string, LockOptions][])("%s is refused and asks for nothing", async (_, options) => {
  const locks = new FakeLocks()
  let calls = 0
  const request = locks.manager("a").request(NAME, options, () => calls++)
  expect(await outcome(request)).toMatchObject({ name: "NotSupportedError" })
  expect(calls).toBe(0)
  expect(locks.entries("a")).toBe(0)
})

test("a request, a withdrawal and a release count from when the browser hears of them", async () => {
  const tasks = new HeldTasks()
  tasks.heldNews.add(OriginTaskKind.LockCall)
  const locks = new FakeLocks(tasks)
  const first = holdAs(locks, "first")
  expect(locks.held(NAME)).toBe(false)
  tasks.run("first", OriginTaskKind.LockCall)
  expect(locks.holder(NAME)).toBe("first")
  tasks.run("first", OriginTaskKind.Grant)

  const abort = new AbortController()
  const second = holdAs(locks, "second", { signal: abort.signal })
  tasks.run("second", OriginTaskKind.LockCall)
  const reason = new Error("too late")
  abort.abort(reason)
  // The client is told at once, while its request still stands in the queue.
  expect(await outcome(second.done)).toBe(reason)
  expect(locks.queued(NAME)).toEqual(["second"])
  tasks.run("second", OriginTaskKind.LockCall)
  expect(locks.queued(NAME)).toEqual([])

  first.release()
  // So is a holder that lets go, before anyone else can have the lock.
  expect(await outcome(first.done)).toBe("resolved")
  expect(locks.holder(NAME)).toBe("first")
  const probe = locks.manager("probe").request(NAME, { ifAvailable: true }, (lock) => lock)
  tasks.run("probe", OriginTaskKind.LockCall)
  tasks.run("probe", OriginTaskKind.Grant)
  expect(await probe).toBeNull()
  tasks.run("first", OriginTaskKind.LockCall)
  expect(locks.held(NAME)).toBe(false)
})

test("a snapshot, a theft and a suspension are heard of later than they happen", async () => {
  const tasks = new HeldTasks()
  tasks.heldNews.add(OriginTaskKind.LockReply)
  const locks = new FakeLocks(tasks)
  const heard: string[] = []
  const hear = (what: string, promise: Promise<unknown>) =>
    void promise.catch(() => {}).finally(() => heard.push(what))
  const robbed = holdAs(locks, "robbed")
  tasks.run("robbed")
  hear("theft", robbed.done)
  const snapshot = locks.manager("reader").query()
  hear("snapshot", snapshot)
  await Promise.resolve()
  void locks.manager("thief").request(NAME, { steal: true }, () => new Promise(() => {}))
  hear("suspension", holdAs(locks, "asleep").done)
  locks.suspend("asleep")()
  await Bun.sleep(0)
  expect(heard).toEqual([])
  expect(locks.holder(NAME)).toBe("thief")
  expect(locks.queued(NAME)).toEqual([])

  tasks.run("reader")
  // It says what was so when it was taken.
  expect((await snapshot).held?.map(({ clientId }) => clientId)).toEqual(["robbed"])
  tasks.run("robbed")
  expect(await outcome(robbed.done)).toMatchObject({ name: "AbortError" })
  tasks.run("asleep")
  await Bun.sleep(0)
  expect(heard).toEqual(["snapshot", "theft", "suspension"])
})

test.each(["exit", "suspend"] as const)(
  "%s of a waiting exclusive client lets the shared request behind it through",
  async (leave) => {
    const locks = new FakeLocks()
    holdAs(locks, "reader", { mode: "shared" })
    holdAs(locks, "writer")
    const late = holdAs(locks, "late", { mode: "shared" })
    await Promise.resolve()
    expect(late.grants).toEqual([])
    locks[leave]("writer")
    await Promise.resolve()
    expect(late.grants).toEqual(["late"])
    expect(locks.queued(NAME)).toEqual([])
  },
)

test("an abort after the callback ran changes nothing", async () => {
  const locks = new FakeLocks()
  const abort = new AbortController()
  const holder = holdAs(locks, "holder", { signal: abort.signal })
  await Promise.resolve()
  abort.abort()
  expect(locks.held(NAME)).toBe(true)
  holder.release()
  expect(await outcome(holder.done)).toBe("resolved")
})

test("whenQueued waits for a request that has to wait, and settles at once when one does", async () => {
  const locks = new FakeLocks()
  const queued = locks.whenQueued(NAME)
  holdAs(locks, "holder")
  await Promise.resolve()
  expect(Bun.peek.status(queued)).toBe("pending")
  holdAs(locks, "waiter")
  await queued
  expect(locks.queued(NAME)).toEqual(["waiter"])
  expect(Bun.peek.status(locks.whenQueued(NAME))).toBe("fulfilled")
})

test("whenFree and held see the last waiter through, not only the current holder", async () => {
  const locks = new FakeLocks()
  const first = holdAs(locks, "first")
  const second = holdAs(locks, "second")
  const free = locks.whenFree(NAME)
  first.release()
  await first.done
  expect(locks.held(NAME)).toBe(true)
  expect(Bun.peek.status(free)).toBe("pending")
  second.release()
  await free
  expect(locks.held(NAME)).toBe(false)
  expect(locks.heldNames()).toEqual([])
})
