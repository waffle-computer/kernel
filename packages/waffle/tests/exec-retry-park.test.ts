import { afterEach, expect, test } from "bun:test"
import { ENOMEM } from "../core/control/errno.js"
import { Signal } from "../proc/types.js"
import { KernelRequestType } from "../vfs/worker/protocol.js"
import { ThreadImageWorkers } from "./threads-runtime-images.js"
import { ThreadedProgram } from "./fixtures/threaded-program.js"
import { compileWat } from "./fixtures/preview1-runtime.js"
import { lazyProgram, until } from "./fixtures/lazy-exec.js"
import {
  GO,
  PATHS,
  ROOT_FD,
  awaitWord,
  bytes,
  spawnThread,
  threaded,
} from "./fixtures/sibling-guests.js"
import { eventually, TEST_CAP_MS } from "./fixtures/relay-lanes.js"
import { HeldPreloadWorker } from "./fixtures/held-preload-worker.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"

const target = "/bin/after"
const file = "wait-for-me"
const request = JSON.stringify({
  executable: target,
  argv: [target],
  env: {},
  cwd: "/",
  exactDescriptors: true,
})
const main =
  spawnThread() +
  bytes(PATHS, request) +
  awaitWord(GO) +
  `(call $proc_exit (i32.sub (i32.const 0) (call $exec (i32.const ${PATHS}) (i32.const ${request.length}))))`
const after = compileWat(
  "stat.wat",
  `(module
  (import "wasi_snapshot_preview1" "path_filestat_get" (func $stat (param i32 i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
  (memory (export "memory") 1)
  (data (i32.const 32) "${file}")
  (func (export "_start")
    (call $exit (call $stat (i32.const ${ROOT_FD}) (i32.const 0) (i32.const 32)
      (i32.const ${file.length}) (i32.const 128)))))`,
)

const program = new ThreadedProgram()
afterEach(() => program.dispose())
useGlobalWorkerRestore(afterEach)

function privateCharges() {
  return program.runtime.sharedMemory
    .snapshot()
    .holders.filter(
      ({ label, scope, declaredBytes }) =>
        label === "guest-memory" && scope === "worker" && declaredBytes > 0,
    ).length
}

const fresh = () => new Worker(new URL("../browser/preview1-worker.ts", import.meta.url).href)
function refuse(): never {
  throw new RangeError("no room for the preload")
}

/** Launch normally until one thread has returned. Only the exec uses the supplied factory. */
async function caller(factory: (attempt: number) => Worker) {
  const images = new ThreadImageWorkers()
  let successor: number | undefined
  let rollbacks = 0
  let staged: unknown
  let posted: unknown
  let attempts = 0
  let replacing = false
  images.intercept = (message, send) => {
    if (!replacing || !message || typeof message !== "object") return send()
    if ("module" in message && "parkLane" in message) posted = message.parkLane
    if (
      !("type" in message) ||
      !("contextKey" in message) ||
      typeof message.contextKey !== "number"
    )
      return send()
    if (message.type === KernelRequestType.ATTACH_SPAWNED_LANE && "park" in message) {
      successor = message.contextKey
      staged = message.park
    }
    if (message.type === KernelRequestType.EXIT_PROCESS && message.contextKey === successor)
      rollbacks++
    send()
  }
  images.install()
  const preview1 = () => (replacing ? factory(++attempts) : fresh())
  const command = await program.start(
    await threaded(main, ""),
    {
      filesystem: { storage: "memory" },
      workers: { preview1 },
    },
    [{ path: target, source: () => after }],
  )
  // The test can end before settlement if a launch invariant fails.
  void command.result.catch(() => {})
  const service = await program.runtime.processes()
  await eventually(() => images.launches.length, 1)
  const { worker } = images.launches[0]!
  await eventually(() => service.isIdleWorker(worker), true)
  const go = () => {
    replacing = true
    images.signal(GO)
  }
  return {
    command,
    go,
    images,
    worker,
    attempts: () => attempts,
    staged: () => staged,
    rollbacks: () => rollbacks,
    posted: () => posted,
  }
}

test(
  "the exec retry gets a delayed filesystem reply on the original park",
  async () => {
    const c = await caller((attempt) => (attempt === 1 ? refuse() : fresh()))
    const held = await lazyProgram(program.runtime, "/" + file)
    try {
      c.go()
      await until(() => c.posted() !== undefined, "the successor bootstrap")
      expect(c.staged()).toBeInstanceOf(SharedArrayBuffer)
      expect(c.posted()).toBe(c.staged())
      await until(() => held.downloads.length > 0, "the successor's file request")
      expect(privateCharges()).toBe(1)
      expect(held.downloads).toHaveLength(1)
      held.finish()
      expect((await program.settled(c.command)).exit).toMatchObject({ kind: "exited", code: 0 })
      expect(c.attempts()).toBe(2)
      expect(c.images.closed.has(c.worker)).toBe(true)
      await eventually(privateCharges, 0)
    } finally {
      held.finish()
    }
  },
  TEST_CAP_MS,
)

test(
  "a second factory refusal aborts both tickets and discards the staged lane",
  async () => {
    const c = await caller(refuse)
    c.go()
    expect((await program.settled(c.command)).exit).toMatchObject({ kind: "exited", code: ENOMEM })
    expect(c.attempts()).toBe(2)
    expect(c.posted()).toBeUndefined()
    expect(c.rollbacks()).toBe(1)
    expect(privateCharges()).toBe(0)
  },
  TEST_CAP_MS,
)

test(
  "killing the caller while its idle Worker stops prevents another factory call",
  async () => {
    const c = await caller(refuse)
    const stopped = Promise.withResolvers<void>()
    c.images.holdStop = (worker) => (worker === c.worker ? stopped.promise : Promise.resolve())
    try {
      c.go()
      await eventually(() => c.images.stopped.has(c.worker), true)
      await c.command.signal(Signal.SIGKILL)
    } finally {
      stopped.resolve()
    }
    expect((await program.settled(c.command)).exit).toMatchObject({
      kind: "signaled",
      code: Signal.SIGKILL,
    })
    expect(c.attempts()).toBe(1)
    expect(c.posted()).toBeUndefined()
    expect(c.rollbacks()).toBe(1)
    expect(privateCharges()).toBe(0)
  },
  TEST_CAP_MS,
)

test(
  "a preload that answers ENOMEM after the post gets no admission retry",
  async () => {
    const c = await caller(() => new HeldPreloadWorker((worker) => worker.refuse(ENOMEM)))
    c.go()
    expect((await program.settled(c.command)).exit).toMatchObject({ kind: "exited", code: ENOMEM })
    expect(c.attempts()).toBe(1)
    expect(c.posted()).toBeUndefined()
    expect(c.rollbacks()).toBe(1)
    await eventually(privateCharges, 0)
  },
  TEST_CAP_MS,
)
