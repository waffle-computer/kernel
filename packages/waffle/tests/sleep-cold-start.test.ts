import { afterEach, expect, test } from "bun:test"
import { WorkerMessageType } from "../browser/worker/message-types.js"
import { EFAULT } from "../core/control/errno.js"
import {
  bytes,
  declareSharedMemoryPlatform,
  type SharedMemoryLedger,
} from "../memory/reservations.js"
import { PAGE_BYTES } from "../memory/wasm-pages.js"
import { ProcessExitKind } from "../proc/types.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import { createRuntime, type Runtime } from "../runtime.js"
import { bounded } from "../testing/page-runner/driver.js"
import { withIsolatedLedger } from "./fixtures/fake-finalizer.js"
import { compileWat } from "./fixtures/preview1-runtime.js"
import { eventually } from "./fixtures/relay-lanes.js"
import { swapGlobalWorker, useGlobalWorkerRestore } from "./helpers/test-worker.js"
import { prepareSleepLeaf, SLEEP_ARENA } from "./sleep-worker-fixture.js"

useGlobalWorkerRestore(afterEach)

const HANG_MS = 60_000
const TEST_MS = 150_000
const SHELL = "/bin/shell"
const ORDINARY = "/bin/ordinary"
const EXEC = "/bin/exec"
const PLAIN = "/bin/plain"
const FAULTING = "/bin/faulting"
/** Live program images that 512 MiB holds, one 64 MiB control grant each. */
const ROOM = 7
const LINE = "Q\n"

const platform = declareSharedMemoryPlatform({
  kind: "bounded",
  budgetBytes: bytes(512 * 1024 * 1024),
  counts: { fixedBuffer: true, sharedMemory: true, privateMemory: false },
})

/** Reads its terminal with the ordinary call, so it can never sleep. Exits with the first byte. */
const ordinaryWat = `(module
  (import "wasi_snapshot_preview1" "fd_read" (func $read (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
  (memory (export "memory") 2 4)
  (data (i32.const 256) "\\00\\02\\00\\00\\07\\00\\00\\00")
  (func (export "_start")
    (drop (call $read (i32.const 0) (i32.const 256) (i32.const 1) (i32.const 280)))
    (call $exit (i32.load8_u (i32.const 512)))))`

/** Replaces itself with the shell. */
const execRequest = JSON.stringify({
  executable: SHELL,
  argv: [SHELL],
  env: {},
  cwd: "/",
  fds: [],
  exactDescriptors: true,
})
const execWat = `(module
  (import "runtime_proc" "exec" (func $exec (param i32 i32) (result i32)))
  (memory (export "memory") 1 1)
  (data (i32.const 64) "${execRequest.replaceAll('"', '\\"')}")
  (func (export "_start")
    (drop (call $exec (i32.const 64) (i32.const ${execRequest.length})))
    unreachable))`

/** Waits for its terminal with both sleep-capable calls, but has no way to sleep. */
const plainWat = `(module
  (import "runtime_proc" "sleep_ppoll" (func $poll (param i32 i32 i32 i32 i32) (result i32)))
  (import "runtime_proc" "sleep_read" (func $read (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
  (memory (export "memory") 2 4)
  (data (i32.const 256) "\\00\\02\\00\\00\\07\\00\\00\\00")
  (data (i32.const 776) "\\01")
  (func (export "_start")
    (if (call $poll (i32.const 768) (i32.const 832) (i32.const 1) (i32.const 896) (i32.const 0))
      (then unreachable))
    (if (i32.ne (i32.load (i32.const 896)) (i32.const 1)) (then unreachable))
    (if (i32.ne (call $read (i32.const 99) (i32.const 256) (i32.const 1) (i32.const 280)) (i32.const -8))
      (then unreachable))
    (if (call $read (i32.const 0) (i32.const 256) (i32.const 1) (i32.const 280)) (then unreachable))
    (call $exit (i32.load8_u (i32.const 512)))))`

/** The last bytes of the two pages a guest starts with: no record fits here. */
const OUTSIDE = `(i32.const ${2 * PAGE_BYTES - 3})`
const exitUnless = (call: string, errno: number, exit: number) =>
  `(if (i32.ne ${call} (i32.const ${errno})) (then (call $exit (i32.const ${exit}))))`

/** Gives each wait an address outside its memory, and exits with the error `sleep_read` returned. */
const faulting = {
  imports: `
    (import "runtime_proc" "sleep_ppoll" (func $poll (param i32 i32 i32 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "fd_read" (func $fd_read (param i32 i32 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "path_open"
      (func $open (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))`,
  start: `
    (i32.store8 (i32.const 48) (i32.const ${"f".charCodeAt(0)}))
    ${exitUnless(
      `(call $open (i32.const 3) (i32.const 0) (i32.const 48) (i32.const 1) (i32.const 1)
        (i64.const 0x66) (i64.const 0) (i32.const 0) (i32.const 40))`,
      0,
      101,
    )}
    ${exitUnless(
      `(call $fd_read (i32.load (i32.const 40)) ${OUTSIDE} (i32.const 1) (i32.const 32))`,
      EFAULT,
      102,
    )}
    ${exitUnless(
      `(call $poll (i32.const 768) ${OUTSIDE} (i32.const 1) (i32.const 32) (i32.const 0))`,
      -EFAULT,
      103,
    )}
    ${exitUnless(
      `(call $poll (i32.const 768) (i32.const 832) (i32.const 1) (i32.const 32) ${OUTSIDE})`,
      -EFAULT,
      104,
    )}
    (call $exit (i32.sub (i32.const 0)
      (call $read (i32.load (i32.const 40)) ${OUTSIDE} (i32.const 1) (i32.const 32))))`,
}

/** Counts the program images that told the page they can sleep. */
function watchPrograms() {
  let count = 0
  let target = Number.POSITIVE_INFINITY
  let reached = Promise.withResolvers<void>()
  const restore = swapGlobalWorker(
    class extends Worker {
      constructor(url: string | URL, options?: WorkerOptions) {
        super(url, options)
        if (options?.name !== "waffle-preview1") return
        this.addEventListener("message", ({ data }: MessageEvent<{ type?: unknown }>) => {
          if (data?.type === WorkerMessageType.SLEEP_ELIGIBLE && ++count >= target)
            reached.resolve()
        })
      }
    },
  )
  /** Settles once `images` more programs waited for input. */
  function waiting(images: number) {
    reached = Promise.withResolvers<void>()
    target = count + images
    return reached.promise
  }
  return { restore, waiting }
}

function open(runtime: Runtime, path: string) {
  const terminal = runtime.openTerminal()
  const { result } = runtime.spawn(path, [], { terminal })
  const type = () => terminal.write(new TextEncoder().encode(LINE))
  return { result: result.then(({ exit }) => exit), type }
}

interface Stage {
  readonly runtime: Runtime
  readonly ledger: SharedMemoryLedger
  readonly images: ReturnType<typeof watchPrograms>
}

async function stage(run: (stage: Stage) => Promise<void>) {
  const shell = await prepareSleepLeaf()
  const reader = await prepareSleepLeaf(SLEEP_ARENA, faulting)
  const guests = [
    { path: ORDINARY, bytes: await compileWat("ordinary.wat", ordinaryWat) },
    { path: EXEC, bytes: await compileWat("exec.wat", execWat) },
    { path: PLAIN, bytes: await compileWat("plain.wat", plainWat) },
  ]
  await withIsolatedLedger(platform, async ({ ledger }) => {
    const images = watchPrograms()
    const runtime = createRuntime({ sharedMemory: platform, filesystem: { storage: "memory" } })
    try {
      const programs = [
        { path: SHELL, source: async () => shell.bytes, prepared: shell.receipt },
        { path: FAULTING, source: async () => reader.bytes, prepared: reader.receipt },
        ...guests.map(({ path, bytes }) => ({ path, source: async () => bytes })),
      ]
      await installPrograms(runtime, [defineProgramPackage({ name: "cold", programs })])
      await run({ runtime, ledger, images })
    } finally {
      images.restore()
      await bounded(runtime.dispose(), HANG_MS, "runtime disposal")
    }
  })
}

const typed = { kind: ProcessExitKind.EXITED, code: LINE.charCodeAt(0) }
const refused = { kind: ProcessExitKind.START_FAILED, error: "ENOMEM" }

const liveImages = (ledger: SharedMemoryLedger) =>
  ledger.snapshot().holders.filter(({ label }) => label === "guest-control").length

test(
  "terminals opened together with no sleeper live all start, however often that happens",
  () =>
    stage(async ({ runtime, images }) => {
      for (const terminals of [ROOM + 2, ROOM + 2]) {
        const waiting = images.waiting(terminals)
        const shells = Array.from({ length: terminals }, () => open(runtime, SHELL))
        const ended = Promise.race(shells.map(({ result }) => result)).then((exit) => {
          throw new Error(`ended before any input: ${JSON.stringify(exit)}`)
        })
        await bounded(Promise.race([waiting, ended]), HANG_MS, "every shell waiting for input")
        for (const shell of shells) shell.type()
        const exits = await bounded(
          Promise.all(shells.map(({ result }) => result)),
          HANG_MS,
          "every shell's exit",
        )
        expect(exits).toEqual(exits.map(() => expect.objectContaining(typed)))
      }
    }),
  TEST_MS,
)

test(
  "the first sleep-capable program of a runtime can arrive by exec",
  () =>
    stage(async ({ runtime, images }) => {
      const waiting = images.waiting(1)
      const program = open(runtime, EXEC)
      const ended = program.result.then((exit) => {
        throw new Error(`ended before any input: ${JSON.stringify(exit)}`)
      })
      await bounded(Promise.race([waiting, ended]), HANG_MS, "the new program waiting for input")
      program.type()
      expect(await bounded(program.result, HANG_MS, "its exit")).toMatchObject(typed)
    }),
  TEST_MS,
)

test(
  "a program that cannot sleep reads and polls through the sleep-capable calls",
  () =>
    stage(async ({ runtime }) => {
      const program = open(runtime, PLAIN)
      program.type()
      expect(await bounded(program.result, HANG_MS, "its exit")).toMatchObject(typed)
    }),
  TEST_MS,
)

for (const exposed of [false, true]) {
  const sleeping = exposed ? "off, since the page took the process service," : "on"
  test(
    `with sleep ${sleeping} a read outside memory fails as fd_read does`,
    () =>
      stage(async ({ runtime }) => {
        if (exposed) await runtime.processes()
        const exit = await bounded(open(runtime, FAULTING).result, HANG_MS, "its exit")
        expect(exit).toMatchObject({ kind: ProcessExitKind.EXITED, code: EFAULT })
      }),
    TEST_MS,
  )
}

test(
  "with only ordinary programs live a refused launch fails, sleep-capable or not",
  () =>
    stage(async ({ runtime, ledger }) => {
      const live = Array.from({ length: ROOM }, () => open(runtime, ORDINARY))
      await eventually(() => liveImages(ledger), ROOM)
      for (const path of [ORDINARY, SHELL]) {
        const exit = await bounded(open(runtime, path).result, HANG_MS, `${path} refusal`)
        expect(exit).toMatchObject(refused)
      }
      for (const program of live) program.type()
      const exits = await bounded(
        Promise.all(live.map(({ result }) => result)),
        HANG_MS,
        "ordinary exits",
      )
      expect(exits).toEqual(exits.map(() => expect.objectContaining(typed)))
    }),
  TEST_MS,
)
