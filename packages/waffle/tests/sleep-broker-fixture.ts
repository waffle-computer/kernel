import { expect } from "bun:test"
import { bindSleepLanes, type DormantFilesystemIdentity } from "../browser/shared-fs-sleep.js"
import { ProcessImages } from "../browser/process-broker/process-images.js"
import { ReadyWorkerPool } from "../browser/process-broker/worker-pool.js"
import { SharedMemoryHost } from "../browser/process-broker/threads/shared-memory.js"
import { TerminalOutputs } from "../browser/process-broker/terminal-outputs.js"
import type { ImageHost } from "../browser/process-broker/image-records.js"
import { PipeReturns } from "../browser/process-broker/pipes/returns.js"
import { CommandScopes } from "../browser/process-broker/command-scopes.js"
import {
  CapturedMemoryKind,
  type CapturedImage,
  type RuntimeWorkerRequest,
} from "../browser/worker/contracts.js"
import { WorkerMessageType } from "../browser/worker/message-types.js"
import { bootEpochNs } from "../core/control/boot-clock.js"
import { claimBootstrap } from "../core/control/bootstrap-claim.js"
import type { SleepJoinKey } from "../core/control/sleep.js"
import { PREPARE_SLEEP_EXPORT, WasmSleepImport } from "../memory/wasm-format.js"
import { preparedContinuations } from "../core/wasi/preview1-abi-summary.js"
import { CompanionModuleCache } from "../interrupt/companion-store.js"
import { declareModuleMemory } from "../memory/declarations.js"
import { bytes, declareSharedMemoryPlatform, SharedMemoryLedger } from "../memory/reservations.js"
import { PAGE_BYTES } from "../memory/wasm-pages.js"
import { ProcessIdentityAllocator } from "../proc/identity.js"
import { OwnerControlType, OwnerPageType } from "../proc/owner/message-types.js"
import type { SleepControlMessage } from "../proc/owner/service-messages.js"
import { allocateOwnerRequestArea } from "../proc/owner/lane.js"
import { ExecutableRegistry } from "../proc/registry.js"
import { ProcessTable, ImagePhase } from "../proc/table.js"
import { createWorkerProcessTransport, workerProcessState } from "../proc/worker-client.js"
import { WorkerPipeBroker } from "../proc/worker-pipes.js"
import { programLauncher } from "../programs/preview1.js"
import type { Runtime, RuntimeProcessContext } from "../runtime.js"
import {
  recordEmptyContinuationImage,
  seedEmptyArenaBuffer,
} from "./fixtures/continuation-owner.js"
import { FakeLocks } from "../../../tools/waffle-sim/origin/locks.ts"
import { ControlledSpareWorker } from "./fixtures/main-spare-harness.js"
import { compileWat } from "./fixtures/preview1-runtime.js"
import { eventually } from "./fixtures/relay-lanes.js"
import { swapGlobalWorker } from "./helpers/test-worker.js"
import { portedFilesystem } from "./owner-page-helpers.js"
import { createTestVfsIdentity } from "./vfs-test-fs.js"

const participantBytes = await compileWat(
  "broker-sleep.wat",
  `(module
  (import "runtime_proc" "${WasmSleepImport.READ}" (func (param i32 i32 i32 i32) (result i32)))
  (import "runtime_proc" "${WasmSleepImport.RESERVE}" (func (param i32 i32) (result i32)))
  (import "runtime_proc" "${WasmSleepImport.RESUME}" (func (result i32)))
  (memory (export "memory") 1 2)
  (func (export "${PREPARE_SLEEP_EXPORT}") (param i32 i32 i32) (result i32) i32.const 0))`,
)
export const participant = new WebAssembly.Module(participantBytes)
declareModuleMemory(participant, participantBytes)
export const activeData = { start: 512, end: 640 }
recordEmptyContinuationImage(participant, "sleep-broker", activeData)
preparedContinuations.add(participant)

export function capture(id: number): CapturedImage {
  const data = new ArrayBuffer(PAGE_BYTES)
  const { firstChunk, top } = seedEmptyArenaBuffer(data)
  const memory = { kind: CapturedMemoryKind.DENSE, totalBytes: PAGE_BYTES, data } as const
  return { id, rooted: true, arena: 0, topChunk: firstChunk, top, generation: 1, memory }
}

function controlledGuests(guests: ControlledSpareWorker[]) {
  const Native = Worker
  const locks = new FakeLocks()
  return swapGlobalWorker(
    class {
      constructor(url: URL | string, options: WorkerOptions) {
        if (options.name !== "waffle-preview1") return new Native(url, options)
        const guest = new ControlledSpareWorker({ locks, clientId: String(guests.length) })
        guests.push(guest)
        return guest.asWorker()
      }
    },
  )
}

/** Real image launcher, ledger, park and attachment lifetimes with delayed physical close. */
export function sleepHarness(refuseWake = false) {
  const platform = declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(512 * 1024 * 1024),
    counts: { fixedBuffer: true, sharedMemory: true, privateMemory: false },
  })
  const ledger = new SharedMemoryLedger(platform)
  const reservations = ledger.openRuntime(platform)
  const identities = new ProcessIdentityAllocator()
  const table = new ProcessTable(identities)
  const transport = createWorkerProcessTransport({ pid: 19, job: 1, identity: identities.buffer })
  const { pid, generation } = transport
  const { signals, job, processIdentity } = workerProcessState(transport)
  const request = { executable: "/bin/shell", argv: ["shell"], cwd: "/", fds: [], env: {}, job }
  const outcome = signals.outcome
  table.createJob(0, false, job, undefined, undefined, pid)
  table.insert({
    pid,
    job,
    parentPid: 0,
    rootPid: pid,
    outcome,
    processIdentity,
    processKind: "process",
    image: { request, generation, phase: ImagePhase.CURRENT, revocations: new Set() },
    revoked: false,
    result: null,
  } as never)
  const initial = createTestVfsIdentity()
  transport.data = { filesystem: initial }
  const ports: MessagePort[] = []
  const filesystem = portedFilesystem(ports)
  const events: string[] = []
  const errors: unknown[] = []
  const ownerDrops = new Map<number, (proven: boolean) => void>()
  const releases = new Map<number, () => void>()
  const rollback = Promise.withResolvers<void>()
  const detaching = Promise.withResolvers<void>()
  const exit = Promise.withResolvers<void>()
  let saved: DormantFilesystemIdentity | undefined
  const connect = filesystem.connect
  const fs = {
    ...filesystem,
    connect(identity: typeof initial, park?: { release(): void }) {
      events.push("connect")
      if (park) releases.set(identity.laneId, park.release)
      return connect(identity)
    },
    async exitSpawned() {
      events.push("exit")
      await exit.promise
    },
    revoke() {
      events.push("revoke")
    },
    async quiesce() {
      events.push("quiesce")
    },
  }
  bindSleepLanes(initial, {
    async detach(identity, unmapped) {
      if (!unmapped) {
        events.push("abandon")
        throw new Error("no lane survives an unproven exit")
      }
      expect(transport.data).toEqual({ filesystem: { contextKey: initial.contextKey } })
      events.push("detach")
      releases.get(identity.laneId)?.()
      await detaching.promise
      const { contextKey, ownerEpoch, caller } = identity
      saved = { contextKey, ownerEpoch, caller, expectedIncarnation: 9n }
      return saved
    },
    async attach(dormant, epoch, park) {
      expect(dormant).toBe(saved!)
      events.push(`attach ${epoch}`)
      const identity = {
        ...createTestVfsIdentity(),
        laneId: initial.laneId + epoch,
        contextKey: initial.contextKey,
      }
      releases.set(identity.laneId, park!.release)
      return {
        identity,
        async rollback(unmapped) {
          expect(unmapped).toBe(true)
          events.push(`rollback ${epoch}`)
          await rollback.promise
          park!.release()
        },
      }
    },
  })
  const controls: SleepControlMessage[] = []
  let nextKey = 1
  const host: Partial<ImageHost> = {
    processOwnerImage(_transport, _fs, extra) {
      if (refuseWake && extra?.sleepWake) throw new RangeError("Owner allocation failed")
      const key = nextKey++
      const { port1, port2 } = new MessageChannel()
      ports.push(port1, port2)
      if (extra?.sleepWake) events.push(`hidden ${extra.sleepWake.wakeEpoch}`)
      extra?.onAccepted?.()
      ownerDrops.set(key, extra!.onSettled!)
      const area = allocateOwnerRequestArea()
      return {
        key,
        channel: {
          ...area,
          attachments: port1,
          doorbell: new SharedArrayBuffer(4),
          fault: new SharedArrayBuffer(4),
        },
      }
    },
    async retireProcessOwnerImage(key) {
      ownerDrops.get(key)?.(true)
      ownerDrops.delete(key)
      events.push(`retired ${key}`)
    },
    processOwnerImageStopped: (key, proven) => events.push(`stopped ${key} ${proven}`),
    processOwnerImageDrain: () => ({
      pending: () => false,
      drain: () => undefined,
      terminated: () => {},
    }),
    launchState: () => ({}),
    neverConstructed() {},
    signalStop() {},
    failObservation: (_pid, error) => errors.push(error),
    revokeExecAccess() {},
    quiesceProcess: (pid) => images.quiesceFinal(pid),
    retireController() {},
    processOwnerImageStopSettled() {},
    notifyExecutionStopped() {},
    nativeReturn: () => undefined,
    watch() {},
    suspended: () => false,
    report: (error) => errors.push(error),
    sendSleep: (message) => controls.push(message),
    collect: () => events.push("collect"),
    closeObservation() {},
    finalizeProcess: async () => {
      events.push("finalized")
    },
  }
  const revokers: (() => void)[] = []
  const context = {
    pid,
    parentPid: 0,
    job,
    generation,
    request,
    outcome,
    module: participant,
    interruptible: true,
    registerRevocation(fn: () => void) {
      revokers.push(fn)
      return () => {
        const index = revokers.indexOf(fn)
        if (index >= 0) revokers.splice(index, 1)
      }
    },
    fail(error: unknown) {
      errors.push(error)
    },
    defaultSignal(signal: number) {
      events.push(`signal ${signal}`)
    },
  } as unknown as RuntimeProcessContext
  const guests: ControlledSpareWorker[] = []
  const workers = new ReadyWorkerPool({ canSpeculateMain: () => false })
  const pipes = new WorkerPipeBroker({})
  const sharedGuests = new SharedMemoryHost(reservations, host.report!, {
    set: setTimeout,
    clear: clearTimeout,
  })
  const terminalOutputs = new TerminalOutputs({ table, reservations }, () => false, host.report!)
  const commands = new CommandScopes()
  const companions = new CompanionModuleCache({ reservations })
  const images: ProcessImages = new ProcessImages(
    {
      table,
      reservations,
      filesystem: fs,
      registry: new ExecutableRegistry(),
      processesPrivate: () => true,
      canSpeculateMain: () => false,
      idleSleepTimeoutMs: 543,
    },
    {
      workers,
      pipes,
      sharedGuests,
      terminalOutputs,
      commands,
      companions,
      hostIdentity: null,
      bootEpochNs: bootEpochNs(),
      pipeReturns: new PipeReturns(reservations.programBuffers),
      rootDirectories: { hasRoot: () => true, bindPipeRegistry() {} } as never,
      transport: { get: () => transport } as never,
      admission: { traceProcess() {} } as never,
      signals: { registerPark: () => () => {} },
    },
    host as ImageHost,
  )
  const restore = controlledGuests(guests)
  const launchProgram = programLauncher({} as Runtime)
  const service = {
    launchWorker: ((launched, options) => {
      const onMessage = () => events.push("replayed")
      return images.launchWorker(launched, { ...options, onMessage })
    }) satisfies ProcessImages["launchWorker"],
  }
  async function launch() {
    const handle = await launchProgram(context, service as never)
    return images.acceptAdapter(pid, generation, handle)!
  }
  async function posted(index: number) {
    await eventually(() => Boolean(guests[index]?.posted.length), true)
    const worker = guests[index]!
    const bootstrap = worker.posted[0] as RuntimeWorkerRequest
    expect(claimBootstrap(bootstrap.runtimeProcess)).toBe(true)
    return { worker, bootstrap }
  }
  async function sleep(index: number, sleepId: number, beforeCommit?: () => void) {
    const { worker } = await posted(index)
    const joinKey: SleepJoinKey = {
      pid,
      generation,
      sourceImageKey: images.ownerImageKey(pid)!,
      attemptId: sleepId,
    }
    controls.length = 0
    images.sleep.receive({ type: OwnerPageType.SLEEP_BEGIN, joinKey })
    await eventually(() => controls.length, 1)
    expect(controls[0]).toEqual({ type: OwnerControlType.SLEEP_BEGIN_ACK, joinKey, ok: true })
    const snapshot = capture(sleepId)
    worker.deliverMessage({ type: WorkerMessageType.SLEEP_CAPTURE, joinKey, snapshot })
    await eventually(() => controls.length, 2)
    expect(controls[1]?.type).toBe(OwnerControlType.SLEEP_CAPTURE_STORED)
    worker.deliverMessage({ type: WorkerMessageType.SLEEP_EXITED })
    beforeCommit?.()
    images.sleep.receive({ type: OwnerPageType.SLEEP_COMMITTED, joinKey, sleepId })
    return { worker, joinKey, snapshot }
  }
  async function dispose() {
    detaching.resolve()
    rollback.resolve()
    exit.resolve()
    for (const guest of guests) guest.completePhysicalExit()
    restore()
    await images.sleep.dispose()
    await Promise.allSettled(images.stopAll())
    workers.dispose()
    await workers.settled()
    terminalOutputs.dispose()
    companions.dispose()
    pipes.dispose()
    reservations.dispose()
    for (const port of ports) port.close()
  }
  return {
    guests,
    transport,
    events,
    errors,
    controls,
    images,
    posted,
    sleep,
    launch,
    exit,
    rollback,
    detaching,
    dispose,
    revokers,
    ledger,
  }
}
