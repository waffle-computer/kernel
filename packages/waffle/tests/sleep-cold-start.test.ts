import { afterEach, expect, test } from "bun:test"
import { WorkerMessageType } from "../browser/worker/message-types.js"
import {
  bytes,
  declareSharedMemoryPlatform,
  type SharedMemoryLedger,
} from "../memory/reservations.js"
import { ProcessExitKind } from "../proc/types.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import { createRuntime, type Runtime } from "../runtime.js"
import { bounded } from "../testing/page-runner/driver.js"
import { withIsolatedLedger } from "./fixtures/fake-finalizer.js"
import { compileWat } from "./fixtures/preview1-runtime.js"
import { eventually } from "./fixtures/relay-lanes.js"
import { swapGlobalWorker, useGlobalWorkerRestore } from "./helpers/test-worker.js"
import { prepareSleepLeaf } from "./sleep-worker-fixture.js"

useGlobalWorkerRestore(afterEach)

const HANG_MS = 60_000
const TEST_MS = 150_000
const SHELL = "/bin/shell"
const ORDINARY = "/bin/ordinary"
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
  readonly programs: ReturnType<typeof watchPrograms>
}

async function stage(run: (stage: Stage) => Promise<void>) {
  const shell = await prepareSleepLeaf()
  const ordinary = await compileWat("ordinary.wat", ordinaryWat)
  await withIsolatedLedger(platform, async ({ ledger }) => {
    const programs = watchPrograms()
    const runtime = createRuntime({ sharedMemory: platform, filesystem: { storage: "memory" } })
    try {
      const installed = [
        { path: SHELL, source: async () => shell.bytes, prepared: shell.receipt },
        { path: ORDINARY, source: async () => ordinary },
      ]
      await installPrograms(runtime, [defineProgramPackage({ name: "cold", programs: installed })])
      await run({ runtime, ledger, programs })
    } finally {
      programs.restore()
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
    stage(async ({ runtime, programs }) => {
      for (const terminals of [ROOM + 2, ROOM + 2]) {
        const waiting = programs.waiting(terminals)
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
