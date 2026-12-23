import { afterEach, expect, setDefaultTimeout, spyOn, test } from "bun:test"
import { BootOutcomeKind } from "../index.js"
import { lookupRuntimeTerminal } from "../core/terminal-handle.js"
import type { LifetimeArm } from "../core/lifetime.js"
import { WorkerLifetimeType, type WorkerLifetimeReply } from "../core/worker-exit-lock.js"
import { MAIN_PRELOAD } from "../browser/worker/preload.js"
import { SharedFilesystem } from "../browser/shared-fs.js"
import {
  BrowserProcessBroker,
  type BrowserProcessBrokerOptions,
} from "../browser/process-broker.js"
import { OwnerRoots } from "../browser/process-broker/owner-roots.js"
import { ProcessOwnerHost } from "../browser/process-broker/process-owner.js"
import { ReadyWorkerPool } from "../browser/process-broker/worker-pool.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import { createRuntime, createRuntimeWith, type Runtime } from "../runtime.js"
import { splitGraph } from "../tooling/runtime-size.js"
import { FakeLocks } from "../../../tools/waffle-sim/origin/locks.ts"
import {
  holdLifetimeArm,
  isMainPreloadMessage,
  onLaterMacrotask,
  quotaExceededError,
} from "./fixtures/main-spare-harness.js"
import { manualClock } from "./fixtures/manual-clock.js"
import { compileWat } from "./fixtures/preview1-runtime.js"
import { swapGlobalWorker, useGlobalWorkerRestore } from "./helpers/test-worker.js"
import { CHILD_LIMIT_MS, SUBPROCESS_TEST_MS } from "./subprocess-caps.js"
import { guestModule, spawnImport } from "./threads-guest-module.js"

setDefaultTimeout(SUBPROCESS_TEST_MS)
useGlobalWorkerRestore(afterEach)

const PROCESS_OWNER_WORKER_NAME = "waffle-process-owner"
const PREVIEW1_WORKER_NAME = "waffle-preview1"
const NOTIFICATION_WORKER_NAME = "waffle-notify"
const DISPLAY_WORKER_NAME = "waffle-display"

const EXIT_ZERO_WAT = `(module
  (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
  (memory (export "memory") 1 2)
  (func (export "_start") (call $exit (i32.const 0))))`

const EXIT_ZERO_BYTES = await compileWat("boot-b1-exit0.wat", EXIT_ZERO_WAT)
const SHARED_MODULE_BYTES = guestModule({ imports: [spawnImport], initial: [] })

interface TrackedBootWorker {
  readonly worker: Worker
  readonly name: string
  readonly clientId: string
  readonly posted: unknown[]
  readonly isMainSpare: () => boolean
  terminated: boolean
  exited: boolean
  completePhysicalExit(): void
  deliverError(message: string): void
}

function isOwnerHoldMessage(
  message: unknown,
): message is { readonly type: typeof WorkerLifetimeType.HOLD; readonly arm: LifetimeArm } {
  return (
    typeof message === "object" &&
    message !== null &&
    "type" in message &&
    message.type === WorkerLifetimeType.HOLD &&
    "arm" in message
  )
}

function emitLifetimeReport(
  worker: Worker,
  entry: TrackedBootWorker,
  arm: LifetimeArm,
  clientId: string,
): void {
  queueMicrotask(() => {
    if (entry.exited) return
    const reply: WorkerLifetimeReply = {
      type: WorkerLifetimeType.REPORT,
      name: arm.exit,
      client: clientId,
    }
    worker.onmessage?.(new MessageEvent("message", { data: reply }))
  })
}

function isCountedWorker(name: string, countOwner: boolean): boolean {
  if (
    name === PREVIEW1_WORKER_NAME ||
    name === NOTIFICATION_WORKER_NAME ||
    name === DISPLAY_WORKER_NAME
  ) {
    return true
  }
  return countOwner && name === PROCESS_OWNER_WORKER_NAME
}

class BootWorkerHarness {
  readonly locks = new FakeLocks()
  readonly tracked: TrackedBootWorker[] = []
  readonly creationOrder: string[] = []
  readonly quotaErrors: string[] = []
  liveSlots = 0
  slotCap = Number.POSITIVE_INFINITY
  countOwnerInSlotCap = true
  holdOwnerReport = false
  holdSpareReport = false
  holdTerminatedSpares = false
  failOwnerConstruction: Error | undefined
  onConstruct: ((name: string) => void) | undefined
  private nextClient = 1

  workersNamed(name: string): TrackedBootWorker[] {
    return this.tracked.filter((entry) => entry.name === name)
  }

  spares(): TrackedBootWorker[] {
    return this.tracked.filter((entry) => entry.isMainSpare())
  }

  releaseAllHeldExits(): void {
    this.holdTerminatedSpares = false
    for (const entry of this.tracked) {
      if (entry.terminated && !entry.exited) entry.completePhysicalExit()
    }
  }

  nextClientId(name: string): string {
    return `${name}-${this.nextClient++}`
  }

  install(): () => void {
    return installBootWorkerHarness(this)
  }
}

function installBootWorkerHarness(harness: BootWorkerHarness): () => void {
  const NativeWorker = globalThis.Worker
  return swapGlobalWorker(
    class extends NativeWorker {
      readonly #entry?: TrackedBootWorker
      readonly #exitGate = Promise.withResolvers<void>()
      #arm?: LifetimeArm
      #mainSpare = false

      constructor(url: string | URL, options?: WorkerOptions) {
        const name = options?.name ?? ""
        harness.creationOrder.push(name)
        harness.onConstruct?.(name)
        if (name === PROCESS_OWNER_WORKER_NAME && harness.failOwnerConstruction) {
          throw harness.failOwnerConstruction
        }
        const counted = isCountedWorker(name, harness.countOwnerInSlotCap)
        if (counted && harness.liveSlots >= harness.slotCap) {
          harness.quotaErrors.push(name)
          throw quotaExceededError(`Worker quota reached for ${name}`)
        }
        super(url, options)
        if (!counted) return
        harness.liveSlots++
        const clientId = harness.nextClientId(name)
        const entry: TrackedBootWorker = {
          worker: this,
          name,
          clientId,
          posted: [],
          isMainSpare: () => this.#mainSpare,
          terminated: false,
          exited: false,
          completePhysicalExit: () => this.#finishExit(),
          deliverError: (message: string) => {
            this.onerror?.({ message, preventDefault() {} } as unknown as ErrorEvent)
          },
        }
        this.#entry = entry
        harness.tracked.push(entry)
      }

      override postMessage(
        message: unknown,
        transfer?: Transferable[] | StructuredSerializeOptions,
      ): void {
        const entry = this.#entry
        if (!entry) {
          if (transfer === undefined) super.postMessage(message)
          else if (Array.isArray(transfer)) super.postMessage(message, transfer)
          else super.postMessage(message, transfer)
          return
        }
        entry.posted.push(message)
        if (isMainPreloadMessage(message)) {
          this.#mainSpare = true
          if (message.lifetime && !this.#arm) {
            this.#arm = message.lifetime
            this.#holdArm(entry, message.lifetime, harness.holdSpareReport)
          }
          super.postMessage({ type: MAIN_PRELOAD })
          return
        }
        if (entry.name === PROCESS_OWNER_WORKER_NAME && isOwnerHoldMessage(message)) {
          this.#arm = message.arm
          this.#holdArm(entry, message.arm, harness.holdOwnerReport)
          return
        }
        if (transfer === undefined) super.postMessage(message)
        else if (Array.isArray(transfer)) super.postMessage(message, transfer)
        else super.postMessage(message, transfer)
      }

      override terminate(): void {
        const entry = this.#entry
        if (!entry) {
          super.terminate()
          return
        }
        entry.terminated = true
        if (harness.holdTerminatedSpares && this.#mainSpare) return
        this.#finishExit()
      }

      #finishExit(): void {
        const entry = this.#entry
        if (!entry || entry.exited) return
        entry.exited = true
        this.#exitGate.resolve()
        if (this.#arm) harness.locks.exit(entry.clientId)
        harness.liveSlots = Math.max(0, harness.liveSlots - 1)
        super.terminate()
      }

      #holdArm(entry: TrackedBootWorker, arm: LifetimeArm, holdReport: boolean): void {
        holdLifetimeArm(
          harness.locks,
          entry.clientId,
          arm,
          this.#exitGate.promise,
          () => entry.exited,
          () => {
            if (!holdReport) emitLifetimeReport(this, entry, arm, entry.clientId)
          },
        )
      }
    },
  )
}

/**
 * Keeps every root's filesystem buffers reachable until the returned call, so the garbage collector
 * never returns their charges. Only the runtime's own release can.
 */
function holdRootIdentities(): () => void {
  const create = SharedFilesystem.prototype.createPrivateIdentity
  const held: ReturnType<typeof create>[] = []
  const spy = spyOn(SharedFilesystem.prototype, "createPrivateIdentity")
  spy.mockImplementation(function (this: SharedFilesystem) {
    const identity = create.call(this)
    held.push(identity)
    return identity
  })
  return () => spy.mockRestore()
}

function createBootHarnessRuntime(options?: { readonly useOwnerLocks?: boolean }) {
  const harness = new BootWorkerHarness()
  const { clock, advance } = manualClock()
  const restoreWorker = harness.install()
  const releaseIdentities = holdRootIdentities()
  const restore = () => {
    releaseIdentities()
    restoreWorker()
  }
  const runtime = createRuntimeWith(
    { filesystem: { storage: "memory" } },
    {
      mainSpareClock: clock,
      mainSpareLocks: () => harness.locks as unknown as LockManager,
      ...(options?.useOwnerLocks ? { ownerLocks: harness.locks as unknown as LockManager } : {}),
    },
  )
  return { harness, clock, advance, restore, runtime }
}

async function installBytesProgram(
  runtime: Runtime,
  path: string,
  bytes: Uint8Array,
): Promise<void> {
  const pkg = defineProgramPackage({
    name: `b1-${path.replaceAll("/", "_")}`,
    programs: [{ path, source: async () => bytes }],
  })
  await installPrograms(runtime, [pkg])
}

function countFilesystemHolders(runtime: Runtime): number {
  return runtime.sharedMemory
    .snapshot()
    .holders.filter(
      (holder) =>
        holder.state !== "idle" &&
        (holder.label === "filesystem-root" || holder.label === "filesystem-slot-table"),
    ).length
}

function filesystemHolderBytes(runtime: Runtime): number {
  let total = 0
  for (const holder of runtime.sharedMemory.snapshot().holders) {
    if (holder.state === "idle") continue
    if (
      holder.label === "filesystem-root" ||
      holder.label === "filesystem-slot-table" ||
      holder.label === "filesystem-cell"
    ) {
      total += holder.declaredBytes
    }
  }
  return total
}

function activeReservedBytes(snapshot: ReturnType<Runtime["sharedMemory"]["snapshot"]>): number {
  let idle = 0
  for (const holder of snapshot.holders) {
    if (holder.state === "idle") idle += holder.declaredBytes
  }
  return snapshot.reservedBytes - idle
}

async function expectReject(promise: Promise<unknown>, pattern: RegExp | string): Promise<void> {
  try {
    await promise
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (typeof pattern === "string") expect(message).toContain(pattern)
    else expect(message).toMatch(pattern)
    return
  }
  throw new Error(`Expected promise to reject matching ${String(pattern)}`)
}

/** Polls until `predicate` holds. The cap only ends a hang, so a slow machine never reaches it. */
async function waitUntil(predicate: () => boolean, label: string): Promise<void> {
  const deadline = performance.now() + CHILD_LIMIT_MS
  while (!predicate()) {
    if (performance.now() >= deadline) throw new Error(`Timed out waiting for: ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

/**
 * A refused root's lane and slot table return once the filesystem kernel confirms it released the
 * process. The caller gets its error without waiting for that reply.
 */
function refusedRootReleased(runtime: Runtime, holdersBefore: number): Promise<void> {
  return waitUntil(
    () => countFilesystemHolders(runtime) === holdersBefore,
    `${holdersBefore} filesystem holders after the refused root`,
  )
}

/** A rejection nothing observes fails the running test once the current macrotask has drained. */
function reportUnhandledRejections(): Promise<void> {
  return new Promise((resolve) => onLaterMacrotask(resolve, 0))
}

function holderKey(holder: { readonly label: string; readonly declaredBytes: number }): string {
  return `${holder.label}:${holder.declaredBytes}`
}

function extraHolders(
  before: ReturnType<Runtime["sharedMemory"]["snapshot"]>,
  after: ReturnType<Runtime["sharedMemory"]["snapshot"]>,
): readonly { readonly label: string; readonly declaredBytes: number }[] {
  const counts = new Map<string, number>()
  for (const holder of before.holders) {
    if (holder.state === "idle") continue
    const key = holderKey(holder)
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  const extra: { readonly label: string; readonly declaredBytes: number }[] = []
  for (const holder of after.holders) {
    if (holder.state === "idle") continue
    const key = holderKey(holder)
    const remaining = counts.get(key) ?? 0
    if (remaining > 0) {
      counts.set(key, remaining - 1)
      continue
    }
    extra.push({ label: holder.label, declaredBytes: holder.declaredBytes })
  }
  return extra
}

async function assertHostOnlyBootCreatesNoSpare(executable: string, cwd: string): Promise<void> {
  const { harness, restore, runtime } = createBootHarnessRuntime()
  try {
    runtime.registerProgram("/bin/host-cmd", {
      command: {
        load: async () => async () => 0,
      },
    })
    await runtime.filesystem.mkdirp("/bin")
    await runtime.filesystem.mkdirp("/tmp")
    await runtime.filesystem.writeFile("/bin/host-cmd", new Uint8Array([1]), { mode: 0o755 })

    const booted = await runtime.boot(executable, { cwd })
    const outcome = await booted.result
    expect(outcome.kind).toBe(BootOutcomeKind.INIT_EXITED)
    expect(harness.spares().length).toBe(0)
  } finally {
    harness.releaseAllHeldExits()
    await runtime.dispose()
    restore()
  }
}

test("createRuntime constructs zero process-owner/preview1 Workers, keeps runtime entry free of process modules, and preserves injected processHost + activation retry/disposal chain", async () => {
  const graph = await splitGraph(["runtime.ts"])
  const eagerModules = Array.from(graph.flowChunks([])).flatMap((chunk) => graph.inputs(chunk))
  expect(eagerModules.some((input) => input.endsWith("browser/process-broker.ts"))).toBe(false)
  expect(eagerModules.some((input) => input.endsWith("proc/supervisor.ts"))).toBe(false)
  expect(eagerModules.some((input) => input.endsWith("proc/start-command.ts"))).toBe(false)
  expect(eagerModules.some((input) => input.endsWith("browser/run-command.ts"))).toBe(false)
  const firstSpawnModules = Array.from(graph.flowChunks(["browser/process-broker.ts"])).flatMap(
    (chunk) => graph.inputs(chunk),
  )
  expect(firstSpawnModules.some((input) => input.endsWith("threads/launch.ts"))).toBe(false)

  const harness = new BootWorkerHarness()
  const restore = harness.install()
  let runtime: Runtime | undefined
  try {
    runtime = createRuntime({ filesystem: { storage: "memory" } })
    await runtime.filesystem.ready()
    expect(harness.creationOrder).not.toContain(PROCESS_OWNER_WORKER_NAME)
    expect(harness.creationOrder).not.toContain(PREVIEW1_WORKER_NAME)
    expect(harness.creationOrder).not.toContain(NOTIFICATION_WORKER_NAME)
    await runtime.dispose()
    runtime = undefined

    let attempts = 0
    let receivedOptions: BrowserProcessBrokerOptions | undefined
    runtime = createRuntime({
      filesystem: { storage: "memory" },
      processHost: async (hostOptions) => {
        attempts++
        receivedOptions = hostOptions
        if (attempts === 1) throw new Error("transient host failure")
        return new BrowserProcessBroker(hostOptions)
      },
    })
    await expect(runtime.processes()).rejects.toThrow("transient host failure")
    expect(attempts).toBe(1)

    const [first, second] = await Promise.all([runtime.processes(), runtime.processes()])
    expect(first).toBe(second)
    expect(attempts).toBe(2)
    expect(receivedOptions?.identities).toBe(runtime.identities)
    await runtime.dispose()
    runtime = undefined

    const gate = Promise.withResolvers<void>()
    const hostCalled = Promise.withResolvers<void>()
    let createdBroker: BrowserProcessBroker | undefined
    let disposeSpyCalls = 0
    runtime = createRuntime({
      filesystem: { storage: "memory" },
      processHost: async (hostOptions) => {
        hostCalled.resolve()
        await gate.promise
        createdBroker = new BrowserProcessBroker(hostOptions)
        const originalDispose = createdBroker.dispose.bind(createdBroker)
        spyOn(createdBroker, "dispose").mockImplementation(() => {
          disposeSpyCalls++
          return originalDispose()
        })
        return createdBroker
      },
    })
    const pendingProcesses = runtime.processes()
    void pendingProcesses.catch(() => {})
    await hostCalled.promise
    const disposing = runtime.dispose()
    gate.resolve()
    await disposing
    await expect(pendingProcesses).rejects.toThrow("Runtime is disposed")
    expect(createdBroker).toBeDefined()
    expect(disposeSpyCalls).toBe(1)
    runtime = undefined
  } finally {
    await runtime?.dispose().catch(() => {})
    restore()
  }
})

test("1 free native Worker slot: ProcessOwnerHost takes the slot first, cold speculative fill fails locally without faulting the broker, and subsequent commands succeed", async () => {
  const { harness, restore, runtime } = createBootHarnessRuntime()
  try {
    await installBytesProgram(runtime, "/bin/exit0", EXIT_ZERO_BYTES)
    harness.slotCap = 1
    let openedSlotsForLaunch = false
    harness.onConstruct = (name) => {
      if (name === PREVIEW1_WORKER_NAME && harness.liveSlots >= 1 && !openedSlotsForLaunch) {
        openedSlotsForLaunch = true
        onLaterMacrotask(() => {
          harness.slotCap = 8
        }, 0)
      }
    }

    const first = await runtime.run("/bin/exit0")
    expect(first.exit).toMatchObject({ kind: "exited", code: 0 })
    const ownerIdx = harness.creationOrder.indexOf(PROCESS_OWNER_WORKER_NAME)
    const previewIdx = harness.creationOrder.indexOf(PREVIEW1_WORKER_NAME)
    expect(ownerIdx).toBeGreaterThanOrEqual(0)
    expect(previewIdx).toBeGreaterThan(ownerIdx)
    expect(harness.quotaErrors).toContain(PREVIEW1_WORKER_NAME)

    const second = await runtime.run("/bin/exit0")
    expect(second.exit).toMatchObject({ kind: "exited", code: 0 })
  } finally {
    harness.releaseAllHeldExits()
    await runtime.dispose()
    restore()
  }
})

test("cold speculative spare onerror stays local without faulting ProcessOwnerHost and delayed native slot release across macrotasks succeeds", async () => {
  const { harness, restore, runtime } = createBootHarnessRuntime()
  try {
    await installBytesProgram(runtime, "/bin/exit0", EXIT_ZERO_BYTES)
    const first = await runtime.run("/bin/exit0")
    expect(first.exit).toMatchObject({ kind: "exited", code: 0 })
    const findStanding = () => harness.spares().find((entry) => !entry.terminated)
    await waitUntil(() => findStanding() !== undefined, "a standing main spare")
    const standing = findStanding()

    harness.holdTerminatedSpares = true
    standing!.deliverError("synthetic cold spare boot failure")
    expect(standing!.terminated).toBe(true)
    expect(standing!.exited).toBe(false)

    harness.slotCap = harness.liveSlots + 1
    onLaterMacrotask(() => {
      standing!.completePhysicalExit()
      harness.slotCap = 16
    }, 15)

    const second = await runtime.run("/bin/exit0")
    expect(second.exit).toMatchObject({ kind: "exited", code: 0 })
    expect(standing!.exited).toBe(true)
  } finally {
    harness.releaseAllHeldExits()
    await runtime.dispose()
    restore()
  }
})

test("refused cwd during initProcessCwd cleans up unadopted root without leaking VfsIdentity or speculative cold spare", async () => {
  // 1. Refused cwd in adoptBootRoot (runtime.boot passes config.cwd directly to initProcessCwd).
  const bootCase = createBootHarnessRuntime()
  try {
    await installBytesProgram(bootCase.runtime, "/sbin/init", EXIT_ZERO_BYTES)
    await bootCase.runtime.filesystem.ready()
    const beforeFsHolders = countFilesystemHolders(bootCase.runtime)

    await expectReject(
      bootCase.runtime.boot("/sbin/init", { cwd: "/no-such-directory" }),
      /Path does not exist|ENOENT/,
    )
    await refusedRootReleased(bootCase.runtime, beforeFsHolders)

    expect(bootCase.harness.workersNamed(PROCESS_OWNER_WORKER_NAME).length).toBe(1)
    expect(bootCase.harness.spares().length).toBe(1)

    // Subsequent library command reuses the speculative cold spare cleanly.
    const ok = await bootCase.runtime.run("/sbin/init")
    expect(ok.exit).toMatchObject({ kind: "exited", code: 0 })

    await bootCase.runtime.dispose()
    for (const entry of bootCase.harness.tracked) {
      expect(entry.exited).toBe(true)
    }
    expect(bootCase.harness.liveSlots).toBe(0)
  } finally {
    bootCase.harness.releaseAllHeldExits()
    await bootCase.runtime.dispose().catch(() => {})
    bootCase.restore()
  }

  // 2. Refused initProcessCwd in adoptCommandRoot (runtime.run).
  const cmdCase = createBootHarnessRuntime()
  const originalInitCwd = SharedFilesystem.prototype.initProcessCwd
  const initCwdSpy = spyOn(SharedFilesystem.prototype, "initProcessCwd")
  try {
    await installBytesProgram(cmdCase.runtime, "/bin/exit0", EXIT_ZERO_BYTES)
    await cmdCase.runtime.filesystem.ready()
    const beforeFsHolders = countFilesystemHolders(cmdCase.runtime)

    let failedOnce = false
    initCwdSpy.mockImplementation(function (this: SharedFilesystem, ...args) {
      if (!failedOnce) {
        failedOnce = true
        return Promise.reject(new Error("refused command root cwd"))
      }
      return originalInitCwd.apply(this, args)
    })

    await expectReject(cmdCase.runtime.run("/bin/exit0"), "refused command root cwd")
    initCwdSpy.mockRestore()
    await refusedRootReleased(cmdCase.runtime, beforeFsHolders)

    expect(cmdCase.harness.workersNamed(PROCESS_OWNER_WORKER_NAME).length).toBe(1)
    expect(cmdCase.harness.spares().length).toBe(1)

    const ok = await cmdCase.runtime.run("/bin/exit0")
    expect(ok.exit).toMatchObject({ kind: "exited", code: 0 })
    await cmdCase.runtime.dispose()
    expect(cmdCase.harness.liveSlots).toBe(0)
  } finally {
    initCwdSpy.mockRestore()
    cmdCase.harness.releaseAllHeldExits()
    await cmdCase.runtime.dispose().catch(() => {})
    cmdCase.restore()
  }
})

test("host-only command and openTerminal never trigger cold preview1 spare fill", async () => {
  const { harness, restore, runtime } = createBootHarnessRuntime()
  try {
    runtime.registerProgram("/bin/host-cmd", {
      command: {
        load: async () => async () => 0,
      },
    })
    await runtime.filesystem.mkdirp("/bin")
    await runtime.filesystem.mkdirp("/tmp")
    await runtime.filesystem.writeFile("/bin/host-cmd", new Uint8Array([1]), { mode: 0o755 })

    const terminal = runtime.openTerminal()
    const lease = (await lookupRuntimeTerminal(terminal)!.acquireLease()) as {
      release(): void
    }
    lease.release()
    expect(harness.workersNamed(PROCESS_OWNER_WORKER_NAME).length).toBe(1)
    expect(harness.spares().length).toBe(0)
    terminal.close()

    const hostResult = await runtime.run("/bin/host-cmd")
    expect(hostResult.exit?.kind).toBe("start-failed")
    expect(harness.spares().length).toBe(0)

    const traversalRun = await runtime.run("/tmp/../bin/host-cmd")
    expect(traversalRun.exit?.kind).toBe("start-failed")
    expect(harness.spares().length).toBe(0)
  } finally {
    harness.releaseAllHeldExits()
    await runtime.dispose()
    restore()
  }

  await assertHostOnlyBootCreatesNoSpare("host-cmd", "/bin")
  await assertHostOnlyBootCreatesNoSpare("../bin/host-cmd", "/tmp")
  await assertHostOnlyBootCreatesNoSpare("/tmp/../bin/host-cmd", "/")
})

test("synchronous runtime.spawn().kill() before launch creates zero process-owner/preview1 Workers and leaves zero unretired roots", async () => {
  const { harness, restore, runtime } = createBootHarnessRuntime()
  try {
    await installBytesProgram(runtime, "/bin/exit0", EXIT_ZERO_BYTES)
    const command = runtime.spawn("/bin/exit0")
    const result = await command.kill()
    expect(result.exit).toBeNull()
    expect(result.stopRequested).toBe("kill")
    expect(harness.workersNamed(PROCESS_OWNER_WORKER_NAME).length).toBe(0)
    expect(harness.workersNamed(PREVIEW1_WORKER_NAME).length).toBe(0)
    expect(harness.spares().length).toBe(0)
  } finally {
    harness.releaseAllHeldExits()
    await runtime.dispose()
    restore()
  }
})

test("runtime.dispose() during ProcessOwnerHost Web Lock handshake and cold spare boot settles cleanly with zero leaked Workers", async () => {
  const { harness, restore, runtime } = createBootHarnessRuntime({ useOwnerLocks: true })
  try {
    await installBytesProgram(runtime, "/bin/exit0", EXIT_ZERO_BYTES)
    harness.holdOwnerReport = true
    harness.holdSpareReport = true

    const running = runtime.run("/bin/exit0")
    void running.catch(() => {})

    await waitUntil(
      () =>
        harness.workersNamed(PROCESS_OWNER_WORKER_NAME).length > 0 && harness.spares().length > 0,
      "the process owner and cold spare Workers",
    )
    expect(harness.workersNamed(PROCESS_OWNER_WORKER_NAME).length).toBe(1)
    expect(harness.spares().length).toBe(1)

    await runtime.dispose()
    await expect(running).rejects.toThrow()
    for (const entry of harness.tracked) {
      expect(entry.terminated).toBe(true)
      expect(entry.exited).toBe(true)
    }
    expect(harness.liveSlots).toBe(0)
  } finally {
    harness.releaseAllHeldExits()
    await runtime.dispose().catch(() => {})
    restore()
  }
})

test("runtime.boot() without graphics overlaps owner and cold clean spare, and boots PID 1 cleanly", async () => {
  const { harness, restore, runtime } = createBootHarnessRuntime()
  try {
    await installBytesProgram(runtime, "/sbin/init", EXIT_ZERO_BYTES)
    const booted = await runtime.boot("/sbin/init")
    const outcome = await booted.result
    expect(outcome.kind).toBe(BootOutcomeKind.INIT_EXITED)

    const ownerIdx = harness.creationOrder.indexOf(PROCESS_OWNER_WORKER_NAME)
    const previewIdx = harness.creationOrder.indexOf(PREVIEW1_WORKER_NAME)
    expect(ownerIdx).toBeGreaterThanOrEqual(0)
    expect(previewIdx).toBeGreaterThan(ownerIdx)
    expect(harness.spares().length).toBeGreaterThanOrEqual(1)
  } finally {
    harness.releaseAllHeldExits()
    await runtime.dispose()
    restore()
  }
})

test("runtime.boot() with graphics starts display() concurrently without speculating a cold spare, and observes sibling rejections cleanly", async () => {
  const { harness, restore, runtime } = createBootHarnessRuntime()
  try {
    await installBytesProgram(runtime, "/sbin/init", EXIT_ZERO_BYTES)
    const display = await runtime.display()
    const session = display.createGraphicsSession(() => {})
    const booted = await runtime.boot("/sbin/init", { graphics: session })
    const outcome = await booted.result
    expect(outcome.kind).toBe(BootOutcomeKind.INIT_EXITED)
    expect(harness.spares().length).toBe(0)
    session.revoke()
  } finally {
    harness.releaseAllHeldExits()
    await runtime.dispose()
    restore()
  }

  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown) => unhandled.push(reason)
  process.on("unhandledRejection", onUnhandled)
  try {
    // Case A: owner activation rejects first while display() rejects later.
    {
      const hostGate = Promise.withResolvers<void>()
      const displayGate = Promise.withResolvers<never>()
      const failingRuntime = createRuntime({
        filesystem: { storage: "memory" },
        processHost: async () => {
          await hostGate.promise
          throw new Error("process host init failed")
        },
      })
      let displayCalls = 0
      const displaySpy = spyOn(failingRuntime, "display").mockImplementation(() => {
        displayCalls++
        return displayGate.promise
      })
      try {
        const fakeSession = {} as NonNullable<Parameters<Runtime["boot"]>[1]>["graphics"]
        const bootPromise = failingRuntime.boot("/sbin/init", { graphics: fakeSession })
        hostGate.resolve()
        await expectReject(bootPromise, "process host init failed")
        displayGate.reject(new Error("late display init failed"))
        await reportUnhandledRejections()
        expect(displayCalls).toBe(1)
        expect(unhandled).toEqual([])
      } finally {
        displaySpy.mockRestore()
        await failingRuntime.dispose().catch(() => {})
      }
    }

    // Case B: display() rejects first while owner activation rejects later.
    {
      const hostGate = Promise.withResolvers<void>()
      const displayGate = Promise.withResolvers<never>()
      const hostStarted = Promise.withResolvers<void>()
      const displayStarted = Promise.withResolvers<void>()
      const failingRuntime = createRuntime({
        filesystem: { storage: "memory" },
        processHost: async () => {
          hostStarted.resolve()
          await hostGate.promise
          throw new Error("late process host init failed")
        },
      })
      let displayCalls = 0
      const displaySpy = spyOn(failingRuntime, "display").mockImplementation(() => {
        displayCalls++
        displayStarted.resolve()
        return displayGate.promise
      })
      try {
        const fakeSession = {} as NonNullable<Parameters<Runtime["boot"]>[1]>["graphics"]
        const bootPromise = failingRuntime.boot("/sbin/init", { graphics: fakeSession })
        // Boot itself has started both, so `processes()` below joins its activation.
        await Promise.all([displayStarted.promise, hostStarted.promise])
        displayGate.reject(new Error("display init failed"))
        await expectReject(bootPromise, "display init failed")
        // Joins the activation boot started, so its rejection has reached boot's sibling too.
        const activation = failingRuntime.processes()
        hostGate.resolve()
        await expectReject(activation, "late process host init failed")
        await reportUnhandledRejections()
        expect(displayCalls).toBe(1)
        expect(unhandled).toEqual([])
      } finally {
        displaySpy.mockRestore()
        await failingRuntime.dispose().catch(() => {})
      }
    }
  } finally {
    process.off("unhandledRejection", onUnhandled)
  }
})

test("incompatible launch pre-clears standing cold spare before SharedRelay creation", async () => {
  const { harness, restore, runtime } = createBootHarnessRuntime()
  const originalEvict = ReadyWorkerPool.prototype.evictAndSettleMainSpareRoom
  const evictSpy = spyOn(ReadyWorkerPool.prototype, "evictAndSettleMainSpareRoom")
  try {
    await runtime.filesystem.mkdirp("/bin")
    await runtime.filesystem.writeFile("/bin/shared-raw", SHARED_MODULE_BYTES, { mode: 0o755 })

    // Tight cap: 1 process-owner + 2 launch slots (SharedRelay + guest Worker) = 3 total.
    // Cold spare occupies slot 2 during adoption and must be evicted and settled BEFORE
    // SharedRelay constructs on slot 2.
    harness.slotCap = 3
    harness.holdTerminatedSpares = true
    let scheduledSpareRelease = false
    evictSpy.mockImplementation(function (this: ReadyWorkerPool) {
      const room = originalEvict.call(this)
      if (room && !scheduledSpareRelease) {
        scheduledSpareRelease = true
        onLaterMacrotask(() => {
          harness.releaseAllHeldExits()
        }, 10)
      }
      return room
    })

    const result = await runtime.run("/bin/shared-raw")
    expect(result.exit).toMatchObject({ kind: "exited", code: 0 })
    expect(scheduledSpareRelease).toBe(true)
    expect(harness.quotaErrors).not.toContain(NOTIFICATION_WORKER_NAME)
  } finally {
    evictSpy.mockRestore()
    harness.releaseAllHeldExits()
    await runtime.dispose()
    restore()
  }
})

test("ProcessOwnerHost Worker constructor failure during runtime.boot() cleans up private VfsIdentity despite latched fault (with GC withheld)", async () => {
  const { harness, restore, runtime } = createBootHarnessRuntime()
  try {
    await installBytesProgram(runtime, "/sbin/init", EXIT_ZERO_BYTES)
    await runtime.filesystem.ready()
    const baselineFsHolders = countFilesystemHolders(runtime)
    const baselineFsBytes = filesystemHolderBytes(runtime)

    harness.failOwnerConstruction = new Error("owner worker construction refused")

    await expect(runtime.boot("/sbin/init")).rejects.toThrow("owner worker construction refused")
    await refusedRootReleased(runtime, baselineFsHolders)

    expect(filesystemHolderBytes(runtime)).toBeLessThanOrEqual(baselineFsBytes)
    expect(harness.spares().length).toBe(0)
  } finally {
    harness.failOwnerConstruction = undefined
    harness.releaseAllHeldExits()
    await runtime.dispose().catch(() => {})
    restore()
  }
})

test("post-adoption commit failures in registerCommandImage and registerRoot release all root buffers and owner request areas with GC withheld", async () => {
  // 1. runtime.run(): warm once so one-time broker/owner buffers are in the baseline, then verify
  // both registerImage() and registerRoot() post-commit failures return exact reservedBytes & holders.
  {
    const { harness, restore, runtime } = createBootHarnessRuntime()
    const originalRegisterImage = ProcessOwnerHost.prototype.registerImage
    const originalRegisterRoot = OwnerRoots.prototype.registerRoot
    const registerImageSpy = spyOn(ProcessOwnerHost.prototype, "registerImage")
    const registerRootSpy = spyOn(OwnerRoots.prototype, "registerRoot")
    try {
      await installBytesProgram(runtime, "/bin/exit0", EXIT_ZERO_BYTES)
      await runtime.filesystem.ready()
      const preWarm = runtime.sharedMemory.snapshot()
      const preWarmFsHolders = countFilesystemHolders(runtime)
      const warm = await runtime.run("/bin/exit0")
      expect(warm.exit).toMatchObject({ kind: "exited", code: 0 })
      await waitUntil(() => {
        const added = extraHolders(preWarm, runtime.sharedMemory.snapshot())
        return (
          added.every((h) => h.label !== "pipe-registry" && h.declaredBytes < 1_000_000) &&
          added.every((h) => !(h.label === "control" && h.declaredBytes === 131_072)) &&
          countFilesystemHolders(runtime) === preWarmFsHolders
        )
      }, "warm command root buffers and guest memory settled")
      const baseline = runtime.sharedMemory.snapshot()

      let failImageOnce = true
      registerImageSpy.mockImplementation(function (this: ProcessOwnerHost, ...args) {
        if (failImageOnce) {
          failImageOnce = false
          throw new Error("synthetic post-commit registerCommandImage failure")
        }
        return originalRegisterImage.apply(this, args)
      })
      await expectReject(
        runtime.run("/bin/exit0"),
        "synthetic post-commit registerCommandImage failure",
      )
      registerImageSpy.mockRestore()
      await waitUntil(
        () =>
          extraHolders(baseline, runtime.sharedMemory.snapshot()).every(
            (h) => h.label === "control" && h.declaredBytes <= 16,
          ),
        "registerCommandImage failure released root buffers and owner request area",
      )
      const afterImageFail = runtime.sharedMemory.snapshot()
      const imageFailExtra = extraHolders(baseline, afterImageFail)
      expect(imageFailExtra.every((h) => h.label === "control" && h.declaredBytes <= 16)).toBe(true)
      expect(
        activeReservedBytes(afterImageFail) - activeReservedBytes(baseline),
      ).toBeLessThanOrEqual(16)

      let failRootOnce = true
      registerRootSpy.mockImplementation(function (this: OwnerRoots, ...args) {
        if (failRootOnce) {
          failRootOnce = false
          throw new Error("synthetic post-commit registerRoot failure")
        }
        return originalRegisterRoot.apply(this, args)
      })
      await expectReject(runtime.run("/bin/exit0"), "synthetic post-commit registerRoot failure")
      registerRootSpy.mockRestore()
      await waitUntil(
        () =>
          extraHolders(afterImageFail, runtime.sharedMemory.snapshot()).every(
            (h) => h.label === "control" && h.declaredBytes <= 16,
          ),
        "registerRoot failure released root buffers and owner request area",
      )
      const afterRootFail = runtime.sharedMemory.snapshot()
      const rootFailExtra = extraHolders(afterImageFail, afterRootFail)
      expect(rootFailExtra.every((h) => h.label === "control" && h.declaredBytes <= 16)).toBe(true)
      expect(
        activeReservedBytes(afterRootFail) - activeReservedBytes(afterImageFail),
      ).toBeLessThanOrEqual(16)

      const next = await runtime.run("/bin/exit0")
      expect(next.exit).toMatchObject({ kind: "exited", code: 0 })
    } finally {
      registerImageSpy.mockRestore()
      registerRootSpy.mockRestore()
      harness.releaseAllHeldExits()
      await runtime.dispose()
      restore()
    }
  }

  // 2. runtime.boot(): post-commit registerRoot() failure releases all four command root buffers
  // (directory, commandTransfer, pipe-registry, ttyTable), owner request area, and private VfsIdentity.
  {
    const { harness, restore, runtime } = createBootHarnessRuntime()
    const originalRegisterRoot = OwnerRoots.prototype.registerRoot
    const registerRootSpy = spyOn(OwnerRoots.prototype, "registerRoot")
    try {
      await installBytesProgram(runtime, "/sbin/init", EXIT_ZERO_BYTES)
      await runtime.filesystem.ready()
      const preBoot = runtime.sharedMemory.snapshot()
      const baselineFsHolders = countFilesystemHolders(runtime)

      let failBootRootOnce = true
      registerRootSpy.mockImplementation(function (this: OwnerRoots, ...args) {
        if (failBootRootOnce) {
          failBootRootOnce = false
          throw new Error("synthetic boot post-commit registerRoot failure")
        }
        return originalRegisterRoot.apply(this, args)
      })
      await expectReject(
        runtime.boot("/sbin/init"),
        "synthetic boot post-commit registerRoot failure",
      )
      registerRootSpy.mockRestore()
      await waitUntil(() => {
        const added = extraHolders(preBoot, runtime.sharedMemory.snapshot())
        return (
          added.every((h) => h.label !== "pipe-registry" && h.declaredBytes < 1_000_000) &&
          added.every((h) => !(h.label === "control" && h.declaredBytes === 131_072)) &&
          countFilesystemHolders(runtime) === baselineFsHolders
        )
      }, "boot registerRoot failure released all root buffers and filesystem holders")
      const bootFailAdded = extraHolders(preBoot, runtime.sharedMemory.snapshot())
      expect(bootFailAdded.filter((h) => h.label === "pipe-registry")).toHaveLength(0)
      expect(bootFailAdded.filter((h) => h.declaredBytes >= 1_000_000)).toHaveLength(0)
      expect(
        bootFailAdded.filter((h) => h.label === "control" && h.declaredBytes === 131_072),
      ).toHaveLength(0)
      expect(
        bootFailAdded.filter((h) => h.label === "control" && h.declaredBytes === 24),
      ).toHaveLength(0)
      expect(countFilesystemHolders(runtime)).toBe(baselineFsHolders)
    } finally {
      registerRootSpy.mockRestore()
      harness.releaseAllHeldExits()
      await runtime.dispose()
      restore()
    }
  }
})
