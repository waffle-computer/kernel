import { afterEach, expect, test } from "bun:test"
import type { SleepComponentModule } from "../browser/process-broker/sleep/component.js"
import { idleRoom } from "../browser/process-broker/threads/memory-room.js"
import { ExecReservations } from "../browser/process-broker/exec/reservations.js"
import type { ReadyWorkerPool } from "../browser/process-broker/worker-pool.js"
import { OwnerControlType, OwnerPageType } from "../proc/owner/message-types.js"
import type { ResolvedExecutable } from "../proc/registry.js"
import { ProcessErrno, ProcessError } from "../proc/types.js"
import { splitGraph } from "../tooling/runtime-size.js"
import { eventually } from "./fixtures/relay-lanes.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"
import { participant, sleepHarness } from "./sleep-broker-fixture.js"
import { launchFixture, loadPageCode } from "./sleep-launch-fixture.js"

useGlobalWorkerRestore(afterEach)

const refusedLoad = { name: "ProcessError", errno: ProcessErrno.AGAIN }

/** Page code that arrives when the test says so. */
function heldLoad() {
  const { promise, resolve } = Promise.withResolvers<void>()
  const load = (): Promise<SleepComponentModule> => promise.then(loadPageCode)
  return { load, arrive: resolve }
}

/** The files that one side of the runtime loads for any launch, and for one that can sleep. */
interface Side {
  readonly entry: string
  readonly launch: readonly string[]
  readonly sleep: string
  readonly code: readonly string[]
}

const sides: readonly Side[] = [
  {
    entry: "runtime.ts",
    launch: ["browser/process-broker.ts"],
    sleep: "browser/process-broker/sleep/page.ts",
    code: [
      "browser/process-broker/sleep/page.ts",
      "browser/process-broker/sleep/lifecycle.ts",
      "browser/process-broker/sleep/receipt.ts",
      "browser/process-broker/sleep/stop.ts",
      "browser/process-broker/sleep/wake.ts",
      "browser/process-broker/sleep/admission.ts",
      "browser/process-broker/sleep/admission-pressure.ts",
      "browser/process-broker/sleep/admission-reservation.ts",
      "browser/process-broker/sleep/until-aborted.ts",
    ],
  },
  {
    entry: "browser/preview1-worker.ts",
    launch: [
      "browser/worker.ts",
      "browser/worker/continuation.ts",
      "browser/worker/restore.ts",
      "proc/abi.ts",
      "proc/worker-client.ts",
    ],
    sleep: "browser/worker/sleep/worker-sleep.ts",
    code: [
      "browser/worker/sleep/worker-sleep.ts",
      "browser/worker/sleep/wake.ts",
      "proc/abi/sleep.ts",
      "core/wasi/sleep-deadline.ts",
    ],
  },
]

test.each(sides)("only a program that can sleep loads the sleep code of $entry", async (side) => {
  const graph = await splitGraph([side.entry])
  const loaded = (modules: readonly string[]) => {
    const chunks = Array.from(graph.flowChunks(modules))
    return new Set(chunks.flatMap((chunk) => graph.inputs(chunk)))
  }
  const ordinary = loaded(side.launch)
  expect(side.code.filter((file) => ordinary.has(file))).toEqual([])
  const sleeping = loaded(side.launch.concat(side.sleep))
  expect(side.code.filter((file) => !sleeping.has(file))).toEqual([])
})

test("before and while the code loads no process sleeps, and launches share the load", async () => {
  const { load, arrive } = heldLoad()
  const { sleep, page, room, admissions, transport } = launchFixture(load)
  const asleep = () => ({
    ready: sleep.ready,
    has: sleep.has(transport.pid),
    pids: Array.from(sleep.pids()),
    roots: Array.from(sleep.roots()),
    request: sleep.request(transport.pid),
    quiesce: sleep.quiesce(transport.pid),
    stop: sleep.stop(transport.pid),
  })
  const none = {
    ready: false,
    has: false,
    pids: [],
    roots: [],
    request: false,
    quiesce: undefined,
    stop: undefined,
  }
  expect(asleep()).toEqual(none)
  const waiting = room()
  const other = sleep.load()
  expect(asleep()).toEqual(none)
  arrive()
  await Promise.all([waiting, other])
  expect(asleep()).toEqual({ ...none, ready: true })
  expect(page.loads).toBe(1)
  expect(admissions.holds(transport)).toBe(true)
  await sleep.dispose()
})

test("a failed load refuses the launch, and the next launch loads again", async () => {
  let load = (): Promise<SleepComponentModule> => Promise.reject(new TypeError("fetch failed"))
  const { sleep, page, room, admissions, transport, revokers, reserved } = launchFixture(() =>
    load(),
  )
  const failure = await room().then(
    () => undefined,
    (error: unknown) => error,
  )
  expect(failure).toMatchObject({ ...refusedLoad, cause: new TypeError("fetch failed") })
  expect(admissions.holds(transport)).toBe(false)
  expect([sleep.ready, revokers.size, reserved()]).toEqual([false, 0, 0])
  load = loadPageCode
  await room()
  expect(admissions.holds(transport)).toBe(true)
  expect(page.loads).toBe(2)
  await sleep.dispose()
})

test("a process that dies while the code loads ends its launch at once", async () => {
  const { load, arrive } = heldLoad()
  const { sleep, room, die, admissions, transport, reserved } = launchFixture(load)
  const waiting = room()
  die()
  await expect(waiting).rejects.toThrow("process exited")
  arrive()
  await sleep.load()
  expect(admissions.holds(transport)).toBe(false)
  expect(reserved()).toBe(0)
  await sleep.dispose()
})

test("disposal ends the wait for the code, which then never starts", async () => {
  const { load, arrive } = heldLoad()
  const { sleep, room, admissions, reserved } = launchFixture(load)
  const waiting = room()
  expect(sleep.dispose()).toBeUndefined()
  await expect(waiting).rejects.toThrow("Process admission is closed")
  arrive()
  await loadPageCode()
  await Bun.sleep(0)
  await expect(sleep.load()).rejects.toThrow("Process admission is closed")
  expect(sleep.ready).toBe(false)
  expect(admissions.active).toBe(false)
  expect(reserved()).toBe(0)
})

test("exposure while the code loads leaves the launch running and turns sleep off", async () => {
  const { load, arrive } = heldLoad()
  const { sleep, room, launch, page, sent } = launchFixture(load)
  const waiting = room()
  page.private = false
  sleep.expose()
  expect(sent).toEqual([])
  arrive()
  await waiting
  launch()
  expect(sent).toEqual([{ type: OwnerControlType.SLEEP_DISABLE }])
  await sleep.dispose()
})

test("a process handed out while the code loads starts and never sleeps", async () => {
  const h = sleepHarness()
  try {
    const { pid, generation } = h.transport
    const launching = h.launch()
    expect(h.images.sleep.ready).toBe(false)
    expect(h.images.has(pid)).toBe(false)
    expect(h.images.handOut(pid)).toBe(h.transport)
    await launching
    expect(h.images.has(pid)).toBe(true)
    await h.posted(0)
    const sourceImageKey = h.images.ownerImageKey(pid)!
    const joinKey = { pid, generation, sourceImageKey, attemptId: 1 }
    h.images.sleep.receive({ type: OwnerPageType.SLEEP_BEGIN, joinKey })
    await eventually(() => h.controls.length, 1)
    expect(h.controls).toEqual([{ type: OwnerControlType.SLEEP_BEGIN_ACK, joinKey, ok: false }])
  } finally {
    await h.dispose()
  }
})

test("an exec waits for the code before it charges anything, and a failed load refuses it", async () => {
  const outcomes = [
    Promise.reject(new ProcessError(ProcessErrno.AGAIN, "Idle sleep could not load")),
    Promise.resolve(),
  ]
  const untouched = new Proxy({} as never, {
    get: (_target, name) => {
      throw new Error(`The exec used ${String(name)} before its code loaded`)
    },
  })
  const execs = new ExecReservations(
    untouched,
    {},
    { transport: { execSuccessor: () => ({}) } as never, workers: untouched },
    untouched,
    { plan: () => undefined, loading: () => outcomes.shift(), holdRelay: () => undefined },
  )
  const program: ResolvedExecutable = {
    kind: "module",
    module: participant,
    adapter: "waffle-preview1",
    execution: { kind: "guest", preview1: true, launch: () => ({ terminate() {} }) },
    interruptible: true,
  }
  const waiting = () => {
    try {
      execs.reserve(19, "/bin/shell", program, undefined)
    } catch (error) {
      return idleRoom(error, {} as ReadyWorkerPool)
    }
    throw new Error("Expected the exec to wait")
  }
  await expect(waiting()).rejects.toMatchObject(refusedLoad)
  await waiting()
})
