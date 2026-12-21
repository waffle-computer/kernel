import { afterEach, describe, expect, test } from "bun:test"
import { EINTR, ENOENT } from "../core/control/errno.js"
import { DescriptorTable } from "../core/descriptors.js"
import { DIRECTORY_OFD_BYTES } from "../core/open-file.js"
import { bytes, declareSharedMemoryPlatform, type CountedKinds } from "../memory/reservations.js"
import { ChargeState } from "../memory/shared-guest.js"
import { waitExec, type ExecWaitHost } from "../proc/abi/exec-wait.js"
import {
  EXEC_COMPLETION_BYTES,
  execCompletionCancelled,
  publishExecCompletion,
  readExecCompletion,
} from "../proc/exec.js"
import {
  allocateOwnerRequestArea,
  OWNER_DOORBELL_BYTES,
  OWNER_LANE_BYTES,
} from "../proc/owner/lane.js"
import { ProcOperation } from "../proc/owner/proc-operation.js"
import { SignalClaim } from "../proc/signals.js"
import {
  ProcessErrno,
  ProcessError,
  ProcessExitKind,
  WaitIdOptions,
  WaitIdType,
} from "../proc/types.js"
import {
  createWorkerProcessTransport,
  WorkerProcessClient,
  workerProcessState,
  type WorkerProcessMessage,
} from "../proc/worker-client.js"
import { createRuntime } from "../runtime.js"
import { withIsolatedLedger } from "./fixtures/fake-finalizer.js"
import { compileWat } from "./fixtures/preview1-runtime.js"

const BOUNDED_COUNTS: CountedKinds = {
  fixedBuffer: true,
  sharedMemory: true,
  privateMemory: false,
}
const PIPELINE_RUNS = 21
const DECODER = new TextDecoder()
const SUBPROCESS_TEST_MS = 60_000

const emptyCodec = {
  export: () => {
    throw new Error("unused export")
  },
  import: () => {
    throw new Error("unused import")
  },
  discard: () => {},
}

const FORK_LANE_RESPONDER_URL = new URL("./fixtures/fork-exec-lane-worker.ts", import.meta.url).href

function makeExecClient(options: {
  readonly onPost: (message: WorkerProcessMessage) => void
  readonly prepareExec?: () => { data?: unknown }
}) {
  const transport = createWorkerProcessTransport({ pid: 10, job: 10 })
  const pageExecCompletion = new SharedArrayBuffer(EXEC_COMPLETION_BYTES)
  let guestAllocations = 0
  const area = allocateOwnerRequestArea({
    lane: () => new SharedArrayBuffer(OWNER_LANE_BYTES),
    body: (initial, maximum) =>
      Reflect.construct(SharedArrayBuffer, [initial, { maxByteLength: maximum }]),
  })
  const channel = new MessageChannel()
  const doorbell = new SharedArrayBuffer(OWNER_DOORBELL_BYTES)
  const fault = new SharedArrayBuffer(4)
  const client = new WorkerProcessClient({
    transport,
    descriptors: new DescriptorTable(),
    codec: emptyCodec,
    postMessage: options.onPost,
    execCompletion: pageExecCompletion,
    allocateShared: (length) => {
      guestAllocations++
      return new SharedArrayBuffer(length)
    },
    prepareExec: options.prepareExec ?? (() => ({})),
    registerRevocation: () => () => {},
    processOwner: {
      lane: area.lane,
      body: area.body,
      doorbell,
      fault,
      attachments: channel.port1,
    },
    signalClaim: SignalClaim.MAIN,
  })
  return {
    transport,
    client,
    pageExecCompletion,
    area,
    doorbell,
    channel,
    guestAllocations: () => guestAllocations,
    dispose: () => {
      channel.port1.close()
      channel.port2.close()
    },
  }
}

function makeWaitHost(
  client: WorkerProcessClient,
  transport: ReturnType<typeof createWorkerProcessTransport>,
  overrides: Partial<ExecWaitHost> = {},
): ExecWaitHost {
  const state = workerProcessState(transport)
  return {
    signalClaim: SignalClaim.MAIN,
    signals: () => state.signals,
    landingPending: () => false,
    checkFatal: () => {},
    afterJobControlAction: () => {},
    withdraw: (completion) => client.withdrawExec(completion),
    abandon: (call) => client.abandonExec(call),
    releaseCompletion: (completion) => client.releaseExecCompletion(completion),
    newCall: () => 1,
    diagnose: () => {},
    ...overrides,
  }
}

function watEscape(text: string): string {
  return text.replaceAll("\\", "\\\\").replaceAll('"', '\\"')
}

const STAGE1_WASM = await compileWat(
  "s2-stage1.wat",
  `(module
    (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
    (memory (export "memory") 1 1)
    (data (i32.const 64) "pipe-ok")
    (func (export "_start")
      (i32.store (i32.const 0) (i32.const 64))
      (i32.store (i32.const 4) (i32.const 7))
      (drop (call $fd_write (i32.const 1) (i32.const 0) (i32.const 1) (i32.const 8)))
      (call $proc_exit (i32.const 0))))`,
)

const RELAY_WASM = await compileWat(
  "s2-relay.wat",
  `(module
    (import "wasi_snapshot_preview1" "fd_read" (func $fd_read (param i32 i32 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
    (memory (export "memory") 1 1)
    (func (export "_start")
      (local $n i32)
      (loop $copy
        (i32.store (i32.const 0) (i32.const 64))
        (i32.store (i32.const 4) (i32.const 64))
        (if (call $fd_read (i32.const 0) (i32.const 0) (i32.const 1) (i32.const 8))
          (then (call $proc_exit (i32.const 2))))
        (local.set $n (i32.load (i32.const 8)))
        (if (i32.eqz (local.get $n)) (then (call $proc_exit (i32.const 0))))
        (i32.store (i32.const 16) (i32.const 64))
        (i32.store (i32.const 20) (local.get $n))
        (if (call $fd_write (i32.const 1) (i32.const 16) (i32.const 1) (i32.const 24))
          (then (call $proc_exit (i32.const 3))))
        (br $copy))))`,
)

// Stage 4 retries one failing exec (/bin/missing -> ENOENT) and then execs /bin/relay!
const STAGE4_MISSING_JSON = JSON.stringify({
  executable: "/bin/missing",
  argv: ["/bin/missing"],
  env: {},
  cwd: "/",
  fds: [],
  exactDescriptors: true,
})
const STAGE4_RELAY_JSON = JSON.stringify({
  executable: "/bin/relay",
  argv: ["/bin/relay"],
  env: {},
  cwd: "/",
  fds: [],
  exactDescriptors: true,
})
const STAGE4_EXEC_WASM = await compileWat(
  "s2-stage4-exec.wat",
  `(module
    (import "runtime_proc" "exec" (func $exec (param i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "fd_close" (func $fd_close (param i32) (result i32)))
    (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
    (memory (export "memory") 1 1)
    (data (i32.const 64) "${watEscape(STAGE4_MISSING_JSON)}")
    (data (i32.const 512) "${watEscape(STAGE4_RELAY_JSON)}")
    (func (export "_start")
      ;; Close the non-exact default preopen on fd 4 so exec inherits only the shared root fd 3.
      (drop (call $fd_close (i32.const 4)))
      ;; Failing retry first (reuses page-owned execCompletion, 0 guest-grant bytes).
      (if (i32.ne (call $exec (i32.const 64) (i32.const ${STAGE4_MISSING_JSON.length})) (i32.const -${ENOENT}))
        (then (call $proc_exit (i32.const 10))))
      ;; Succeeding exec into /bin/relay (reuses same page-owned execCompletion).
      (drop (call $exec (i32.const 512) (i32.const ${STAGE4_RELAY_JSON.length})))
      (call $proc_exit (i32.const 11))))`,
)

// 4-stage pipeline root: opens 3 pipes ([4,5], [6,7], [8,9]), spawns 4 stages inheriting preopen
// fd 3 (triggering one 32-byte `shareDirectoryOfd` per root), closes its pipe copies, waits all 4.
const SPAWN_S1 = JSON.stringify({
  executable: "/bin/stage1",
  argv: ["/bin/stage1"],
  env: {},
  cwd: "/",
  job: 0,
  fds: [
    { child: 1, parent: 5 },
    { child: 3, parent: 3 },
  ],
})
const SPAWN_S2 = JSON.stringify({
  executable: "/bin/relay",
  argv: ["/bin/relay"],
  env: {},
  cwd: "/",
  job: 0,
  fds: [
    { child: 0, parent: 4 },
    { child: 1, parent: 7 },
    { child: 3, parent: 3 },
  ],
})
const SPAWN_S3 = JSON.stringify({
  executable: "/bin/relay",
  argv: ["/bin/relay"],
  env: {},
  cwd: "/",
  job: 0,
  fds: [
    { child: 0, parent: 6 },
    { child: 1, parent: 9 },
    { child: 3, parent: 3 },
  ],
})
const SPAWN_S4 = JSON.stringify({
  executable: "/bin/stage4",
  argv: ["/bin/stage4"],
  env: {},
  cwd: "/",
  job: 0,
  fds: [
    { child: 0, parent: 8 },
    { child: 1, parent: 1 },
    { child: 3, parent: 3 },
  ],
})
const PIPELINE_ROOT_WASM = await compileWat(
  "s2-4stage-pipeline.wat",
  `(module
    (import "wasi_snapshot_preview1" "fd_close" (func $fd_close (param i32) (result i32)))
    (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
    (import "runtime_proc" "pipe" (func $pipe (param i32) (result i32)))
    (import "runtime_proc" "spawn" (func $spawn (param i32 i32) (result i32)))
    (import "runtime_proc" "waitid" (func $waitid (param i32 i32 i32 i32) (result i32)))
    (memory (export "memory") 1 1)
    (data (i32.const 256) "${watEscape(SPAWN_S1)}")
    (data (i32.const 768) "${watEscape(SPAWN_S2)}")
    (data (i32.const 1280) "${watEscape(SPAWN_S3)}")
    (data (i32.const 1792) "${watEscape(SPAWN_S4)}")
    (func $join (param $pid i32)
      (if (i32.le_s (local.get $pid) (i32.const 0)) (then (call $proc_exit (i32.const 20))))
      (if (i32.lt_s
            (call $waitid
              (i32.const ${WaitIdType.P_PID})
              (local.get $pid)
              (i32.const ${WaitIdOptions.WEXITED})
              (i32.const 80))
            (i32.const 0))
        (then (call $proc_exit (i32.const 21)))))
    (func (export "_start")
      (local $p1 i32)
      (local $p2 i32)
      (local $p3 i32)
      (local $p4 i32)
      ;; 3 pipes -> [4,5], [6,7], [8,9]
      (if (call $pipe (i32.const 16)) (then (call $proc_exit (i32.const 1))))
      (if (call $pipe (i32.const 24)) (then (call $proc_exit (i32.const 2))))
      (if (call $pipe (i32.const 32)) (then (call $proc_exit (i32.const 3))))
      (local.set $p1 (call $spawn (i32.const 256) (i32.const ${SPAWN_S1.length})))
      (local.set $p2 (call $spawn (i32.const 768) (i32.const ${SPAWN_S2.length})))
      (local.set $p3 (call $spawn (i32.const 1280) (i32.const ${SPAWN_S3.length})))
      (local.set $p4 (call $spawn (i32.const 1792) (i32.const ${SPAWN_S4.length})))
      (drop (call $fd_close (i32.const 4)))
      (drop (call $fd_close (i32.const 5)))
      (drop (call $fd_close (i32.const 6)))
      (drop (call $fd_close (i32.const 7)))
      (drop (call $fd_close (i32.const 8)))
      (drop (call $fd_close (i32.const 9)))
      (call $join (local.get $p1))
      (call $join (local.get $p2))
      (call $join (local.get $p3))
      (call $join (local.get $p4))
      (call $proc_exit (i32.const 0))))`,
)

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const fn of cleanups.splice(0).toReversed()) fn()
})

async function waitForSettledControlGrants(
  read: () => { readonly holders: readonly { readonly label: string; readonly state: string }[] },
): Promise<void> {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    const stillLive = read().holders.some(
      (holder) => holder.label === "guest-control" && holder.state === ChargeState.Live,
    )
    if (!stillLive) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

async function runBoundedPipelineCheck(): Promise<void> {
  const platform = declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(512 * 1024 * 1024),
    counts: BOUNDED_COUNTS,
  })
  await withIsolatedLedger(platform, async ({ ledger }) => {
    const runtime = createRuntime({
      filesystem: { storage: "memory" },
      sharedMemory: platform,
    })
    try {
      await runtime.filesystem.mkdirp("/bin")
      await runtime.filesystem.writeFile("/bin/stage1", STAGE1_WASM, { mode: 0o755 })
      await runtime.filesystem.writeFile("/bin/relay", RELAY_WASM, { mode: 0o755 })
      await runtime.filesystem.writeFile("/bin/stage4", STAGE4_EXEC_WASM, { mode: 0o755 })
      await runtime.filesystem.writeFile("/bin/pipeline", PIPELINE_ROOT_WASM, { mode: 0o755 })

      for (let run = 0; run < PIPELINE_RUNS; run++) {
        const chunks: Uint8Array[] = []
        const handle = runtime.spawn("/bin/pipeline", [], {
          stdout: { onChunk: (chunk) => void chunks.push(chunk.slice()) },
        })
        const result = await handle.result
        expect(result.exit).toMatchObject({ kind: ProcessExitKind.EXITED, code: 0 })
        expect(DECODER.decode(Buffer.concat(chunks))).toBe("pipe-ok")
      }

      // Wait for exited Workers' asynchronous `close` events to settle their control grants.
      await waitForSettledControlGrants(() => ledger.snapshot())

      // GC is completely withheld (FakeFinalizer never fired).
      const snap = ledger.snapshot()
      const debtHolders = snap.holders.filter((holder) => holder.state === ChargeState.Debt)
      expect(snap.debtBytes).toBe(PIPELINE_RUNS * DIRECTORY_OFD_BYTES)
      expect(debtHolders).toHaveLength(PIPELINE_RUNS)
      for (const holder of debtHolders) {
        expect(holder.label).toBe("guest-control")
        expect(holder.scope).toBe("worker")
        expect(holder.declaredBytes).toBe(DIRECTORY_OFD_BYTES)
      }
    } finally {
      await runtime.dispose()
    }
  })
}

describe("per-image EXEC_COMPLETION_BYTES buffer reuse and residual quota", () => {
  test("repeated ordinary exec (including failing retries and pre-post throw) reuses page-owned completion with 0 guest allocations", () => {
    let failPrepare = true
    const posted: SharedArrayBuffer[] = []
    const env = makeExecClient({
      prepareExec: () => {
        if (failPrepare) {
          failPrepare = false
          throw new ProcessError(ProcessErrno.ACCES, "pre-post prepare failure")
        }
        return {}
      },
      onPost: (message) => {
        if (message.operation !== ProcOperation.EXEC) return
        posted.push(message.completion)
        publishExecCompletion(message.completion, -ENOENT, new Error("not found"))
      },
    })
    cleanups.push(env.dispose)

    const request = {
      executable: "/bin/missing",
      argv: ["/bin/missing"],
      env: {},
      cwd: "/",
      fds: [],
    }
    // 1. Pre-post throw MUST clear busy so the next exec still reuses pageExecCompletion.
    expect(() => env.client.exec(10, request, 0, 1)).toThrow("pre-post prepare failure")
    expect(env.guestAllocations()).toBe(0)

    // 2. Five failing retries reuse pageExecCompletion after waitExec confirms each reply.
    const host = makeWaitHost(env.client, env.transport)
    for (let i = 0; i < 5; i++) {
      const completion = env.client.exec(10, request, 0, i + 2)
      expect(completion).toBe(env.pageExecCompletion)
      const result = waitExec(host, env.client.wake, completion, 0)
      expect(result).toBe(-ENOENT)
    }
    expect(posted).toHaveLength(5)
    for (const buf of posted) expect(buf).toBe(env.pageExecCompletion)
    expect(env.guestAllocations()).toBe(0)
  })

  test("repeated child-mode forkExec reuses page-owned completion across failing retries and success with 0 guest allocations", async () => {
    const posted: SharedArrayBuffer[] = []
    let attempt = 0
    const env = makeExecClient({
      onPost: (message) => {
        if (message.operation !== ProcOperation.FORK_EXEC_RESOLVE) return
        posted.push(message.completion)
        attempt++
        if (attempt <= 2) {
          publishExecCompletion(message.completion, -ENOENT, new Error(`miss-${attempt}`))
          return
        }
        publishExecCompletion(message.completion, 0)
      },
    })
    cleanups.push(env.dispose)

    const responder = new Worker(FORK_LANE_RESPONDER_URL, { type: "module" })
    cleanups.push(() => responder.terminate())
    const ready = Promise.withResolvers<void>()
    responder.onmessage = () => ready.resolve()
    responder.postMessage({
      area: env.area,
      doorbell: env.doorbell,
      directory: env.transport.directory,
      replyResult: 99,
      count: 2,
    })
    await ready.promise

    const request = { executable: "/bin/app", argv: ["/bin/app"], env: {}, cwd: "/", fds: [] }
    const signals = { signalMask: 0n, signalIgnore: 0n, signalPending: 0n }
    const diagnostics: string[] = []
    expect(
      env.client.forkExec(99, signals, request, {
        onDiagnostic: (text) => void diagnostics.push(text),
      }),
    ).toBe(-ENOENT)
    expect(
      env.client.forkExec(99, signals, request, {
        onDiagnostic: (text) => void diagnostics.push(text),
      }),
    ).toBe(-ENOENT)
    expect(env.client.forkExec(99, signals, request)).toBe(99)
    expect(env.client.forkExec(99, signals, request)).toBe(99)

    expect(posted).toHaveLength(4)
    for (const buf of posted) expect(buf).toBe(env.pageExecCompletion)
    expect(env.guestAllocations()).toBe(0)
    expect(diagnostics).toHaveLength(2)
  })

  test("signal-withdrawn exec keeps busy set until -EINTR rollback reply, and nested exec falls back without clobbering outer", () => {
    const completions: SharedArrayBuffer[] = []
    const env = makeExecClient({
      onPost: (message) => {
        if (message.operation === ProcOperation.EXEC) completions.push(message.completion)
      },
    })
    cleanups.push(env.dispose)

    const request = { executable: "/bin/app", argv: ["/bin/app"], env: {}, cwd: "/", fds: [] }

    // 1. Start outer exec -> occupies pageExecCompletion (`busy = true`).
    const outer = env.client.exec(10, request, 0, 1)
    expect(outer).toBe(env.pageExecCompletion)

    // 2. Withdraw outer exec -> CANCELLED is stamped, NOT yet rolled back by page, so busy stays true!
    let waitTicks = 0
    let nestedBuffer: SharedArrayBuffer | undefined
    const host = makeWaitHost(env.client, env.transport, {
      isJobStopped: () => waitTicks === 0,
      wait: () => {
        waitTicks++
        if (waitTicks === 1) {
          // Outer has been withdrawn (CANCELLED), page has NOT answered -EINTR yet!
          expect(execCompletionCancelled(outer)).toBe(true)
          // Nested signal-handler exec fires while outer is still unsettled -> MUST allocate fresh
          // guest buffer and MUST NOT call resetExecCompletion(outer)!
          nestedBuffer = env.client.exec(10, request, 0, 2)
          expect(nestedBuffer).not.toBe(outer)
          expect(env.guestAllocations()).toBe(1)
          // Outer's CANCELLED state is completely intact (not reset/clobbered)!
          expect(execCompletionCancelled(outer)).toBe(true)
          expect(readExecCompletion(outer)).toBeNull()
          // Finish nested exec: releasing nested buffer MUST NOT clear outer's busy flag!
          publishExecCompletion(nestedBuffer, -ENOENT, new Error("nested-miss"))
          const nestedResult = waitExec(
            makeWaitHost(env.client, env.transport),
            env.client.wake,
            nestedBuffer,
            0,
          )
          expect(nestedResult).toBe(-ENOENT)
          // Still busy while outer awaits its -EINTR rollback reply -> another nested falls back too!
          const secondNested = env.client.exec(10, request, 0, 3)
          expect(secondNested).not.toBe(outer)
          expect(env.guestAllocations()).toBe(2)
          // Now page completes outer's -EINTR rollback!
          publishExecCompletion(outer, -EINTR)
        }
      },
    })

    const outerResult = waitExec(host, env.client.wake, outer, 0)
    expect(outerResult).toBeUndefined()

    // 3. ONLY now that `readExecCompletion(outer)` confirmed the -EINTR rollback reply is busy
    //    cleared -> the retry reuses `pageExecCompletion` with 0 additional guest allocations!
    const retry = env.client.exec(10, request, 0, 4)
    expect(retry).toBe(env.pageExecCompletion)
    expect(env.guestAllocations()).toBe(2)
  })

  test(
    "21-pipeline bounded run with GC withheld asserts 0 B pipe + exec debt and exact 21 x 32 B = 672 B shareDirectoryOfd residual quota",
    runBoundedPipelineCheck,
    SUBPROCESS_TEST_MS,
  )
})
