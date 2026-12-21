import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { ENOMEM } from "../core/control/errno.js"
import { MAX_RUNTIME_THREADS } from "../core/control/thread-limits.js"
import {
  ProcessThreadImages,
  type BuiltThreadImage,
} from "../browser/process-broker/threads/images.js"
import { TerminalOutputs } from "../browser/process-broker/terminal-outputs.js"
import { SocketLaneManager } from "../browser/process-broker/socket-lanes.js"
import { ThreadAttachmentEpoch } from "../browser/process-broker/threads/attachments.js"
import { bytes as reservedBytes } from "../memory/platform.js"
import { SharedMemoryLedger, type ProcessPlan, type Ticket } from "../memory/reservations.js"
import {
  SharedMemoryAdmissionError,
  SharedMemoryRefusalKind,
} from "../memory/shared-memory-refusal.js"
import { SharedGuestBackings } from "../memory/shared-guest-backings.js"
import { WorkerMessageType } from "../browser/worker/message-types.js"
import type { ThreadLaunchPayload } from "../proc/owner/thread-spawns.js"
import { LaunchObserver } from "./fixtures/launch-observer.js"
import { eventually, TEST_CAP_MS } from "./fixtures/relay-lanes.js"
import {
  awaitWord,
  bytes,
  DONE,
  GO,
  MAIN_READY,
  PATHS,
  spawnThread,
  threaded,
} from "./fixtures/sibling-guests.js"
import { execSuccessor, successorCode, successorPath } from "./fixtures/thread-exec.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"

// The Worker of a thread that ended runs the next thread of the same process image.

let launch: LaunchObserver
let errors: ReturnType<typeof spyOn<Console, "error">>
beforeEach(() => {
  launch = new LaunchObserver()
  errors = spyOn(console, "error").mockImplementation(() => {})
})
afterEach(async () => {
  await launch.dispose()
  errors.mockRestore()
})
useGlobalWorkerRestore(afterEach)

const reported = () => errors.mock.calls.flat().join("\n")

/** Main starts one thread, one more on GO, and exits on MAIN_READY. Its threads return at once. */
async function sequence(thread = "") {
  const command = await launch.start(
    await threaded(spawnThread() + awaitWord(GO) + spawnThread() + awaitWord(MAIN_READY), thread),
  )
  const service = await launch.program.runtime.processes()
  const { worker } = launch.images.launches[0]!
  await eventually(() => service.isIdleWorker(worker), true)
  const finish = async () => {
    launch.images.signal(MAIN_READY)
    const { exit } = await launch.program.settled(command)
    expect(exit).toMatchObject({ kind: "exited", code: 0 })
  }
  return { command, finish, service, worker }
}

describe("the Worker of an ended thread", () => {
  test(
    "runs the process's next thread on buffers of its own, and stops with the process",
    async () => {
      const { finish, service, worker } = await sequence()
      launch.images.signal(GO)
      await eventually(() => launch.images.launches.length, 2)
      const [first, second] = launch.images.launches
      expect(second!.worker).toBe(worker)
      expect(second!.entry).toMatchObject({ launch: 2 })
      expect(second!.entry.tid).not.toBe(first!.entry.tid)
      for (const path of ["parkLane", "filesystem.sab", "processOwner.body"]) {
        const one = first!.buffers.find((buffer) => buffer.path === path)
        const next = second!.buffers.find((buffer) => buffer.path === path)
        expect(one).toBeDefined()
        expect(next!.id).not.toBe(one!.id)
      }
      await eventually(() => service.isIdleWorker(worker), true)
      await finish()
      expect(launch.images.closed.has(worker)).toBe(true)
      expect(reported()).toBe("")
    },
    TEST_CAP_MS,
  )

  test(
    "runs no thread after it failed while idle, and its process goes on",
    async () => {
      const { finish, worker } = await sequence()
      const message = "left over"
      const data = { type: WorkerMessageType.IDLE_FAILED, launch: 1, message }
      worker.onmessage!(new MessageEvent("message", { data }))
      await eventually(() => launch.images.closed.has(worker), true)
      expect(reported()).toContain(message)
      launch.images.signal(GO)
      await eventually(() => launch.images.launches.length, 2)
      expect(launch.images.launches[1]!.worker).not.toBe(worker)
      await finish()
    },
    TEST_CAP_MS,
  )

  test(
    "leaves the process when it dies idle",
    async () => {
      const { finish, service, worker } = await sequence()
      worker.terminate()
      await eventually(() => service.isIdleWorker(worker), false)
      launch.images.signal(GO)
      await eventually(() => launch.images.launches.length, 2)
      expect(launch.images.launches[1]!.worker).not.toBe(worker)
      await finish()
    },
    TEST_CAP_MS,
  )

  test(
    "is stopped, not kept, when the process's memory closes before its next thread starts",
    async () => {
      const { finish, worker } = await sequence()
      const reuse = spyOn(
        SharedGuestBackings.prototype as unknown as { reuseSharedGuest(): never },
        "reuseSharedGuest",
      ).mockImplementationOnce(() => {
        throw new Error("Shared guest backing admission is sealed")
      })
      try {
        launch.images.signal(GO)
        await eventually(() => launch.images.closed.has(worker), true)
        expect(reuse).toHaveBeenCalledTimes(1)
        expect(launch.images.launches).toHaveLength(1)
      } finally {
        reuse.mockRestore()
      }
      await finish()
    },
    TEST_CAP_MS,
  )
})

describe("a thread whose idle Worker's launch finds no memory", () => {
  const refusing = {
    "for its terminal buffer": () => spyOn(TerminalOutputs.prototype, "openTracked"),
    "for its attachments": () => spyOn(ThreadAttachmentEpoch.prototype, "attach"),
    "for the last buffer before the owner knows it": () =>
      spyOn(SocketLaneManager.prototype, "prepare"),
  }
  test.each(Object.entries(refusing))(
    "waits for that Worker to exit and runs on a new one: refused %s",
    async (_when, refuse) => {
      const { finish, worker } = await sequence()
      const refused = refuse().mockImplementationOnce(() => {
        throw noMemory()
      })
      try {
        launch.images.signal(GO)
        await eventually(() => launch.images.launches.length, 2)
        expect(launch.images.launches[1]!.worker).not.toBe(worker)
        expect(launch.images.closed.has(worker)).toBe(true)
        await eventually(() => launch.images.started.size, 2)
      } finally {
        refused.mockRestore()
      }
      await finish()
      expect(reported()).toBe("")
    },
    TEST_CAP_MS,
  )
})

const replacement = JSON.stringify({
  executable: successorPath,
  argv: [successorPath],
  env: {},
  cwd: "/",
  fds: [],
})
const execSuccessorProgram = `(drop (call $exec (i32.const ${PATHS}) (i32.const ${replacement.length})))`

/** A process with one idle Worker, which runs `main` on `go`, and another program beside it. */
async function idleBesideSuccessor(
  main: string,
  other: () => Uint8Array<ArrayBuffer> | Promise<Uint8Array<ArrayBuffer>> = execSuccessor,
) {
  const guest = spawnThread() + bytes(PATHS, replacement) + awaitWord(GO) + main
  const command = await launch.start(await threaded(guest, ""), undefined, [
    { path: successorPath, source: async () => other() },
  ])
  const service = await launch.program.runtime.processes()
  const { worker } = launch.images.launches[0]!
  await eventually(() => service.isIdleWorker(worker), true)
  // The successor brings a second memory, so the first one is picked while it is the only one.
  const words = new Int32Array(launch.images.memory.buffer)
  const go = () => {
    Atomics.store(words, GO / Int32Array.BYTES_PER_ELEMENT, 1)
    Atomics.notify(words, GO / Int32Array.BYTES_PER_ELEMENT)
  }
  return { command, go, worker }
}

type Admit = (runtime: symbol, plan: ProcessPlan) => Ticket

/** What the ledger throws when it has no room. */
function noMemory() {
  const none = reservedBytes(0)
  return new SharedMemoryAdmissionError({
    kind: SharedMemoryRefusalKind.BUDGET,
    requested: none,
    available: none,
    budget: none,
    awaitingRelease: none,
    uncollected: none,
  })
}

/** The ledger refuses the images `refuses` picks by their number; `images` counts all that asked. */
function refuseImages(refuses: (image: number) => boolean, failure = noMemory()) {
  const ledger = SharedMemoryLedger.prototype as unknown as { admit: Admit }
  const real = ledger.admit
  let images = 0
  const admit = spyOn(ledger, "admit").mockImplementation(function (this: unknown, runtime, plan) {
    if (plan.connection && refuses(++images)) throw failure
    return real.call(this, runtime, plan)
  })
  return { images: () => images, restore: () => admit.mockRestore() }
}

const refuseOnce = (nth = 1) => refuseImages((image) => image === nth)

describe("an idle Worker and a launch that finds no memory", () => {
  test(
    "is stopped by its process's exec, which releases the old memory",
    async () => {
      const { command, go, worker } = await idleBesideSuccessor(execSuccessorProgram)
      go()
      const { exit } = await launch.program.settled(command)
      expect(exit).toMatchObject({ kind: "exited", code: successorCode })
      expect(launch.images.closed.has(worker)).toBe(true)
    },
    TEST_CAP_MS,
  )

  test(
    "is stopped for an exec the ledger refused, which then succeeds",
    async () => {
      const { command, go } = await idleBesideSuccessor(execSuccessorProgram)
      const refused = refuseOnce()
      try {
        go()
        const { exit } = await launch.program.settled(command)
        expect(exit).toMatchObject({ kind: "exited", code: successorCode })
        expect(refused.images()).toBe(2)
      } finally {
        refused.restore()
      }
    },
    TEST_CAP_MS,
  )

  test.each([
    ["a second refusal", noMemory(), 2],
    [
      "a configuration error",
      new SharedMemoryAdmissionError({
        kind: SharedMemoryRefusalKind.CONFIGURATION,
        configuration: "undeclared-module-memory",
      }),
      1,
    ],
  ] as const)(
    "%s returns ENOMEM to the old program without another launch",
    async (_reason, failure, attempts) => {
      const main = `(call $proc_exit (i32.sub (i32.const 0)
        (call $exec (i32.const ${PATHS}) (i32.const ${replacement.length}))))`
      const { command, go, worker } = await idleBesideSuccessor(main)
      const refused = refuseImages(() => true, failure)
      try {
        go()
        expect((await launch.program.settled(command)).exit).toMatchObject({
          kind: "exited",
          code: ENOMEM,
        })
        expect(refused.images()).toBe(attempts)
        expect(launch.images.closed.has(worker)).toBe(true)
        expect(launch.images.launches).toHaveLength(1)
      } finally {
        refused.restore()
      }
    },
    TEST_CAP_MS,
  )

  test(
    "is stopped for a program the ledger refused, which then starts",
    async () => {
      const { command, go, worker } = await idleBesideSuccessor("")
      const refused = refuseOnce()
      try {
        const other = launch.program.runtime.spawn(successorPath, [])
        const { exit } = await other.result
        expect(exit).toMatchObject({ kind: "exited", code: successorCode })
        expect(refused.images()).toBe(2)
        expect(launch.images.closed.has(worker)).toBe(true)
      } finally {
        refused.restore()
      }
      go()
      expect((await launch.program.settled(command)).exit).toMatchObject({ code: 0 })
    },
    TEST_CAP_MS,
  )

  test(
    "is stopped for another process's thread the ledger refused, which then runs",
    async () => {
      const joining = () => threaded(spawnThread() + awaitWord(DONE), "")
      const { command, go, worker } = await idleBesideSuccessor("", joining)
      const refused = refuseOnce(2) // The other program's main image asks first, then its thread.
      try {
        const { exit } = await launch.program.runtime.spawn(successorPath, []).result
        expect(exit).toMatchObject({ kind: "exited", code: 0 })
        expect(refused.images()).toBe(3)
        expect(launch.images.launches).toHaveLength(2)
        expect(launch.images.closed.has(worker)).toBe(true)
      } finally {
        refused.restore()
      }
      go()
      expect((await launch.program.settled(command)).exit).toMatchObject({ code: 0 })
    },
    TEST_CAP_MS,
  )
})

/** Keep `worker` alive after the page stops it, until the test lets it exit. */
function holdExit(worker: Worker) {
  const exit = Promise.withResolvers<void>()
  const asked = Promise.withResolvers<void>()
  const terminate = worker.terminate.bind(worker)
  worker.terminate = (() => {
    asked.resolve()
    return exit.promise.then(terminate)
  }) as typeof worker.terminate
  return { asked: asked.promise, release: exit.resolve }
}

describe("several launches that find no memory together", () => {
  test(
    "all wait for the one idle Worker, and all start",
    async () => {
      const { command, go, worker } = await idleBesideSuccessor("")
      const exit = holdExit(worker)
      const refused = refuseImages(() => !launch.images.closed.has(worker))
      try {
        const others = [1, 2].map(() => launch.program.runtime.spawn(successorPath, []).result)
        await eventually(() => refused.images(), 2)
        exit.release()
        for (const { exit } of await Promise.all(others))
          expect(exit).toMatchObject({ kind: "exited", code: successorCode })
        expect(refused.images()).toBe(4)
      } finally {
        exit.release()
        refused.restore()
      }
      go()
      expect((await launch.program.settled(command)).exit).toMatchObject({ code: 0 })
    },
    TEST_CAP_MS,
  )

  test(
    "wait for an idle Worker whose stop began before they asked",
    async () => {
      const { command, go, worker } = await idleBesideSuccessor("")
      const exit = holdExit(worker)
      const data = { type: WorkerMessageType.IDLE_FAILED, launch: 1, message: "left over" }
      worker.onmessage!(new MessageEvent("message", { data }))
      await exit.asked
      const refused = refuseImages(() => !launch.images.closed.has(worker))
      try {
        const other = launch.program.runtime.spawn(successorPath, []).result
        await eventually(() => refused.images(), 1)
        exit.release()
        expect((await other).exit).toMatchObject({ kind: "exited", code: successorCode })
      } finally {
        exit.release()
        refused.restore()
      }
      go()
      expect((await launch.program.settled(command)).exit).toMatchObject({ code: 0 })
    },
    TEST_CAP_MS,
  )
})

const payload = (ticket: number, mainImage: number): ThreadLaunchPayload => ({
  ticket,
  mainImage,
  rooted: true,
  creator: mainImage,
  pid: mainImage,
  tid: ticket + 1,
  startArg: 0,
})

/** A page whose every place has a Worker. Each thread's end leaves its Worker idle. */
async function fullPage() {
  const idle: { readonly owner: number; readonly exit: () => void }[] = []
  const built = new Map<number, { readonly end: () => void; readonly reused: boolean }>()
  const failed: number[] = []
  const exits = new Map<number, PromiseWithResolvers<void>>()
  const build = async (launched: ThreadLaunchPayload): Promise<BuiltThreadImage> => {
    const owner = launched.mainImage
    const index = idle.findIndex((worker) => worker.owner === owner)
    const taken = index < 0 ? undefined : idle.splice(index, 1)[0]
    const exited = Promise.withResolvers<void>()
    const over = Promise.withResolvers<void>()
    const exit = taken?.exit ?? exited.resolve
    if (!taken) exits.set(launched.ticket, exited)
    const end = () => {
      idle.push({ owner, exit })
      over.resolve()
    }
    built.set(launched.ticket, { end, reused: taken !== undefined })
    return {
      key: launched.ticket,
      admit() {},
      abort() {},
      started: Promise.resolve(true),
      stopping: over.promise,
      stopped: over.promise,
      ...(taken ? {} : { workerExited: exited.promise }),
    }
  }
  const evicted: (() => void)[] = []
  const threads: ProcessThreadImages = new ProcessThreadImages(
    {
      build,
      idle: {
        serves: ({ mainImage }) => idle.some(({ owner }) => owner === mainImage),
        evict() {
          const oldest = idle.shift()
          if (!oldest) return false
          const gone = Promise.withResolvers<void>()
          threads.workerLeaving(gone.promise)
          evicted.push(() => {
            oldest.exit()
            gone.resolve()
          })
          return true
        },
      },
    },
    {
      threadReady() {},
      threadFailed: (ticket) => failed.push(ticket),
      report: (error) => {
        throw error
      },
    },
  )
  for (let ticket = 0; ticket < MAX_RUNTIME_THREADS; ticket++) threads.launch(payload(ticket, 1))
  await eventually(() => built.size, MAX_RUNTIME_THREADS)
  return { built, evicted, failed, threads }
}

describe("a page full of thread Workers", () => {
  test("gives a process its own idle Worker without stopping one", async () => {
    const page = await fullPage()
    page.built.get(0)!.end()
    await Bun.sleep(0)
    expect(page.threads.running).toBe(MAX_RUNTIME_THREADS)
    page.threads.launch(payload(100, 1))
    await eventually(() => page.built.get(100)?.reused, true)
    expect(page.evicted).toHaveLength(0)
    expect(page.threads.running).toBe(MAX_RUNTIME_THREADS)
  })

  test("stops an idle Worker for another process, whose thread starts once it is gone", async () => {
    const page = await fullPage()
    page.built.get(0)!.end()
    await Bun.sleep(0)
    page.threads.launch(payload(100, 2))
    await Bun.sleep(0)
    expect(page.evicted).toHaveLength(1)
    expect(page.built.has(100)).toBe(false)
    expect(page.failed).toEqual([])
    page.evicted[0]!()
    await eventually(() => page.built.get(100)?.reused, false)
    expect(page.threads.running).toBe(MAX_RUNTIME_THREADS)
    expect(page.failed).toEqual([])
  })

  test("stops an idle Worker for a launch that was already waiting when its thread ended", async () => {
    const page = await fullPage()
    page.threads.exiting(0)
    page.threads.launch(payload(100, 2))
    page.built.get(0)!.end()
    await eventually(() => page.evicted.length, 1)
    page.evicted[0]!()
    await eventually(() => page.built.has(100), true)
    expect(page.failed).toEqual([])
  })
})
