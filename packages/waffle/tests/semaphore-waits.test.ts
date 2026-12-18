import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { SharedFilesystem } from "../browser/shared-fs.js"
import { EACCES, EAGAIN, EBADF, EFAULT, EINTR, EINVAL, ETIMEDOUT } from "../core/control/errno.js"
import { SEM_FILE_BYTES, SemWaitMode } from "../core/wasi/semaphore-constants.js"
import type { VfsConnection, VfsIdentity } from "../vfs/runtime-bridge.js"
import {
  SEMAPHORE_WORKER_CELLS,
  SemaphoreWorkerCell,
  type SemaphoreCommand,
  type SemaphoreWorkerInit,
  type TestHandler,
} from "./fixtures/semaphore-worker.js"

const PATH = "sem.test"
const MEMORY_BYTES = 4 * 65_536
/** A deadline no passing test reaches. */
const HANG_CAP_MS = 60_000

const settle = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms))

/** An errno, and the word the call wrote when it succeeded. */
interface WordResult {
  readonly errno: number
  readonly value?: number
}

/** One process, or one more thread of it, that calls the imports on its own thread. */
class Guest {
  readonly park = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)
  readonly cells = new Int32Array(
    new SharedArrayBuffer(SEMAPHORE_WORKER_CELLS * Int32Array.BYTES_PER_ELEMENT),
  )
  private readonly worker = new Worker(
    new URL("./fixtures/semaphore-worker.ts", import.meta.url).href,
    { type: "module" },
  )
  private reply = Promise.withResolvers<unknown>()

  constructor(
    readonly identity: VfsIdentity,
    connect: (park: {
      readonly sab: SharedArrayBuffer
      release(): void
      unproven(): void
      expose(): void
    }) => VfsConnection,
    thread = false,
  ) {
    const connection = connect({ sab: this.park, release() {}, unproven() {}, expose() {} })
    this.worker.onmessage = ({ data }) => {
      if ("error" in data) this.reply.reject(new Error(data.error))
      else this.reply.resolve(data.value)
    }
    this.worker.onerror = (event) => this.reply.reject(new Error(event.message))
    this.worker.postMessage(
      {
        connection,
        park: this.park,
        cells: this.cells.buffer,
        thread,
      } satisfies SemaphoreWorkerInit,
      [connection.port],
    )
  }

  ready(): Promise<unknown> {
    return this.reply.promise
  }

  call<T = number>(command: SemaphoreCommand): Promise<T> {
    this.reply = Promise.withResolvers<unknown>()
    this.worker.postMessage(command)
    return this.reply.promise as Promise<T>
  }

  attach(fd: number, out?: number) {
    return this.call<WordResult>({ op: "attach", fd, out })
  }

  value(id: number, out?: number) {
    return this.call<WordResult>({ op: "value", id, out })
  }

  post(id: number) {
    return this.call({ op: "post", id })
  }

  tryTake(id: number) {
    return this.call({ op: "wait", id, mode: SemWaitMode.TRY })
  }

  wait(id: number, handler?: TestHandler) {
    return this.call({ op: "wait", id, mode: SemWaitMode.WAIT, handler })
  }

  waitUntil(id: number, timeoutMs: number, handler?: TestHandler) {
    return this.call({ op: "wait", id, mode: SemWaitMode.UNTIL, timeoutMs, handler })
  }

  get handled(): number {
    return Atomics.load(this.cells, SemaphoreWorkerCell.HANDLED)
  }

  signal(): void {
    Atomics.store(this.cells, SemaphoreWorkerCell.SIGNAL, 1)
    this.wake()
  }

  stop(): void {
    Atomics.store(this.cells, SemaphoreWorkerCell.STOPPED, 1)
    this.wake()
  }

  resume(): void {
    Atomics.store(this.cells, SemaphoreWorkerCell.STOPPED, 0)
    Atomics.notify(this.cells, SemaphoreWorkerCell.STOPPED)
  }

  terminate(): void {
    this.worker.terminate()
  }

  private wake(): void {
    const word = new Int32Array(this.park)
    Atomics.add(word, 0, 1)
    Atomics.notify(word, 0)
  }
}

let filesystem: SharedFilesystem
let guests: Guest[]

beforeEach(async () => {
  guests = []
  filesystem = new SharedFilesystem({ storage: "memory" })
  await filesystem.ready()
  await filesystem.writeFile(`/${PATH}`, new Uint8Array(SEM_FILE_BYTES))
})

afterEach(async () => {
  for (const guest of guests) guest.terminate()
  await filesystem.dispose()
})

async function started(guest: Guest): Promise<Guest> {
  guests.push(guest)
  await guest.ready()
  return guest
}

function spawn(): Promise<Guest> {
  const identity = filesystem.createIdentity()
  return started(new Guest(identity, (park) => filesystem.connect(identity, park)))
}

function startThread({ identity }: Guest): Promise<Guest> {
  return started(new Guest(identity, (park) => filesystem.connectSibling(identity, park), true))
}

/** A process with the semaphore open. */
async function user(path = PATH): Promise<{ readonly guest: Guest; readonly id: number }> {
  const guest = await spawn()
  const fd = await guest.call({ op: "open", path })
  const { errno, value } = await guest.attach(fd)
  expect(errno).toBe(0)
  return { guest, id: value! }
}

/** Give a wait time to block, and check that nothing has ended it. */
async function expectBlocked(waiting: Promise<unknown>): Promise<void> {
  const pending = Symbol("pending")
  expect(await Promise.race([waiting, settle().then(() => pending)])).toBe(pending)
}

/** Wait for `condition`, bounded by the hang cap. */
async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + HANG_CAP_MS
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`${what} did not happen`)
    await settle(1)
  }
}

describe("the semaphore imports", () => {
  test("check their arguments", async () => {
    const { guest, id } = await user()
    const fd = await guest.call({ op: "open", path: PATH })
    expect(await guest.attach(fd, MEMORY_BYTES - 3)).toEqual({ errno: EFAULT })
    expect(await guest.attach(fd, -1)).toEqual({ errno: EFAULT })
    expect(await guest.attach(fd + 1)).toEqual({ errno: EBADF })
    // A read-only directory fails on its rights first, as it does in the kernel.
    const directory = await guest.call({ op: "open", path: ".", directory: true })
    expect(await guest.attach(directory)).toEqual({ errno: EACCES })
    expect(await guest.value(id, MEMORY_BYTES - 3)).toEqual({ errno: EFAULT })
    expect(await guest.value(id, MEMORY_BYTES - 4)).toEqual({ errno: 0, value: 0 })
    expect(await guest.call({ op: "wait", id, mode: SemWaitMode.UNTIL + 1 })).toBe(EINVAL)
    expect(await guest.wait(id + 1)).toBe(EINVAL)
    expect(await guest.post(-1)).toBe(EINVAL)
    expect(await guest.call({ op: "detach", id })).toBe(0)
    expect(await guest.tryTake(id)).toBe(EINVAL)
  })

  test("try takes a unit only when there is one", async () => {
    const { guest, id } = await user()
    expect(await guest.tryTake(id)).toBe(EAGAIN)
    expect(await guest.post(id)).toBe(0)
    expect(await guest.tryTake(id)).toBe(0)
    expect(await guest.tryTake(id)).toBe(EAGAIN)
  })
})

describe("waiting for a post", () => {
  test("two processes take turns", async () => {
    const ROUNDS = 300
    await filesystem.writeFile("/sem.back", new Uint8Array(SEM_FILE_BYTES))
    const a = await user()
    const b = await user()
    const openBack = async ({ guest }: typeof a) =>
      (await guest.attach(await guest.call({ op: "open", path: "sem.back" }))).value!
    const [backA, backB] = [await openBack(a), await openBack(b)]
    const played = Promise.all([
      a.guest.call({ op: "alternate", take: a.id, give: backA, times: ROUNDS }),
      b.guest.call({ op: "alternate", take: backB, give: b.id, times: ROUNDS }),
    ])
    const { guest: starter, id } = await user()
    expect(await starter.post(id)).toBe(0)
    expect(await played).toEqual([0, 0])
    expect(await starter.value(id)).toEqual({ errno: 0, value: 1 })
  })

  test("every unit goes to exactly one of eight waiters", async () => {
    const WAITERS = 8
    const EACH = 125
    const waiters = await Promise.all(Array.from({ length: WAITERS }, () => user()))
    const poster = await user()
    const taken = waiters.map(({ guest, id }) => guest.call({ op: "takeMany", id, times: EACH }))
    expect(await poster.guest.call({ op: "postMany", id: poster.id, times: WAITERS * EACH })).toBe(
      0,
    )
    expect(await Promise.all(taken)).toEqual(waiters.map(() => 0))
    expect(await poster.guest.tryTake(poster.id)).toBe(EAGAIN)
  })

  test("a killed waiter takes no unit", async () => {
    const victim = await user()
    const { guest, id } = await user()
    const abandoned = victim.guest.wait(victim.id)
    await expectBlocked(abandoned)
    victim.guest.terminate()
    await filesystem.quiesce(victim.guest.identity)
    expect(await guest.post(id)).toBe(0)
    expect(await guest.value(id)).toEqual({ errno: 0, value: 1 })
  })

  test("a stopped waiter leaves the unit to others until it continues", async () => {
    const stopped = await user()
    const { guest, id } = await user()
    const waiting = stopped.guest.wait(stopped.id)
    await expectBlocked(waiting)
    stopped.guest.stop()
    await settle()
    expect(await guest.post(id)).toBe(0)
    expect(await guest.wait(id)).toBe(0)
    expect(await guest.post(id)).toBe(0)
    await expectBlocked(waiting)
    stopped.guest.resume()
    expect(await waiting).toBe(0)
    expect(await guest.tryTake(id)).toBe(EAGAIN)
  })

  test("a thread that waits learns that another thread closed the semaphore", async () => {
    const { guest, id } = await user()
    const thread = await startThread(guest)
    const waiting = thread.wait(id)
    await expectBlocked(waiting)
    expect(await guest.call({ op: "detach", id })).toBe(0)
    expect(await waiting).toBe(EINVAL)
  })
})

describe("a deadline", () => {
  test("ends the wait, and one that has passed still takes a ready unit", async () => {
    const { guest, id } = await user()
    expect(await guest.waitUntil(id, 20)).toBe(ETIMEDOUT)
    expect(await guest.waitUntil(id, -1_000)).toBe(ETIMEDOUT)
    expect(await guest.post(id)).toBe(0)
    expect(await guest.waitUntil(id, -1_000)).toBe(0)
    expect(await guest.tryTake(id)).toBe(EAGAIN)
  })

  test("does not stop a post from ending the wait earlier", async () => {
    const { guest, id } = await user()
    const poster = await user()
    const waiting = guest.waitUntil(id, HANG_CAP_MS)
    await expectBlocked(waiting)
    expect(await poster.guest.post(poster.id)).toBe(0)
    expect(await waiting).toBe(0)
  })
})

describe("a signal handler", () => {
  test.each([
    ["without a deadline, when its action has no SA_RESTART", false, { restart: false }],
    ["with a deadline, when its action has no SA_RESTART", true, { restart: false }],
    ["with a deadline, whatever its action", true, { restart: true }],
  ] as const)("interrupts a wait %s", async (_name, timed, handler) => {
    const { guest, id } = await user()
    const waiting = timed ? guest.waitUntil(id, HANG_CAP_MS, handler) : guest.wait(id, handler)
    await expectBlocked(waiting)
    guest.signal()
    expect(await waiting).toBe(EINTR)
    expect(guest.handled).toBe(1)
    // The interrupted wait left nothing behind that could take the next unit.
    expect(await guest.post(id)).toBe(0)
    expect(await guest.value(id)).toEqual({ errno: 0, value: 1 })
  })

  test("with SA_RESTART lets a wait without a deadline go on", async () => {
    const { guest, id } = await user()
    const poster = await user()
    const waiting = guest.wait(id, { restart: true })
    await expectBlocked(waiting)
    guest.signal()
    await until(() => guest.handled === 1, "the handler")
    await expectBlocked(waiting)
    expect(await poster.guest.post(poster.id)).toBe(0)
    expect(await waiting).toBe(0)
  })

  test("may post the semaphore its own thread waits on", async () => {
    const { guest, id } = await user()
    const waiting = guest.wait(id, { restart: true, posts: id })
    await expectBlocked(waiting)
    guest.signal()
    expect(await waiting).toBe(0)
    expect(await guest.tryTake(id)).toBe(EAGAIN)
  })

  test("does not turn a ready unit into an error", async () => {
    const { guest, id } = await user()
    expect(await guest.post(id)).toBe(0)
    guest.signal()
    expect(await guest.wait(id, { restart: false })).toBe(0)
    expect(await guest.tryTake(id)).toBe(EAGAIN)
  })
})
