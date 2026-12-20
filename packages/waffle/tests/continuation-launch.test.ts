import { bootEpochNs } from "../core/control/boot-clock.js"
import { allocateSharedControl } from "../memory/control.js"
import { describe, expect, test } from "bun:test"
import { join } from "node:path"
import { CommandScopes } from "../browser/process-broker/command-scopes.js"
import { installContinuationHooks } from "../browser/process-broker/continuation/hooks.js"
import {
  RestoreLauncher,
  type RestoreLaunch,
} from "../browser/process-broker/continuation/launch.js"
import type { ImageHost } from "../browser/process-broker/image-records.js"
import { ProcessImages } from "../browser/process-broker/process-images.js"
import { ProcessOwnerHost } from "../browser/process-broker/process-owner.js"
import { PipeReturns } from "../browser/process-broker/pipes/returns.js"
import type { RootDirectories } from "../browser/process-broker/root-directories.js"
import type { SenderAdmission } from "../browser/process-broker/sender-admission.js"
import type { SpawnReceipts } from "../browser/process-broker/spawn-receipts.js"
import { TerminalOutputs } from "../browser/process-broker/terminal-outputs.js"
import { SharedMemoryHost } from "../browser/process-broker/threads/shared-memory.js"
import { supportsContinuation } from "../browser/process-broker/threads/main-launch.js"
import { ReadyWorkerPool } from "../browser/process-broker/worker-pool.js"
import { ContinuationFailure } from "../browser/worker/completion.js"
import {
  CapturedMemoryKind,
  type RuntimeWorkerMessage,
  type RuntimeWorkerRequest,
} from "../browser/worker/contracts.js"
import { CommandContinuation } from "../browser/worker/continuation.js"
import { ForkError } from "../browser/worker/continuation-types.js"
import { WorkerMessageType } from "../browser/worker/message-types.js"
import { restoreCommand } from "../browser/worker/restore.js"
import { EAGAIN } from "../core/control/errno.js"
import { GuestFault, guestOutcome } from "../core/control/guest-exit.js"
import { PARK_LANE_BYTES, ParkLaneWord, PermitState } from "../core/control/park-lane.js"
import { resumeCommand } from "../core/wasi.js"
import { preparedContinuations } from "../core/wasi/preview1-abi-summary.js"
import { registerSendOrThrowPost } from "../core/worker-post.js"
import { CompanionModuleCache } from "../interrupt/companion-store.js"
import { ContinuationAbi } from "../interrupt/continuation-abi.js"
import { defaultSharedMemoryPlatform } from "../memory/platform.js"
import { bytes, declareSharedMemoryPlatform, SharedMemoryLedger } from "../memory/reservations.js"
import { ChargeState } from "../memory/shared-guest.js"
import { PAGE_BYTES } from "../memory/wasm-pages.js"
import { ProcessIdentityAllocator } from "../proc/identity.js"
import { OwnerControlType, RestoreStep } from "../proc/owner/message-types.js"
import type { OwnerControlMessage } from "../proc/owner/service.js"
import type { RestoreControlMessage, RestorePayload } from "../proc/owner/service-messages.js"
import { PipePublicationRegistry } from "../proc/pipes.js"
import { ExecutableRegistry } from "../proc/registry.js"
import { ProcessTable } from "../proc/table.js"
import { ProcessErrno, Signal } from "../proc/types.js"
import { WorkerPipeBroker } from "../proc/worker-pipes.js"
import { WorkerProcessBroker } from "../proc/worker-broker.js"
import { createWorkerProcessTransport } from "../proc/worker-client.js"
import { preview1Launch } from "../programs/preview1.js"
import { loadContinuationHost } from "./continuation-fork-assets.js"
import {
  assertContinuationSuccess,
  CONTINUATION_DEADLINE_MS,
  CONTINUATION_PATH,
  type ContinuationHost,
  withContinuation,
} from "./continuation-fork-cases.js"
import { ABORTED, Guest, stopCase } from "./continuation-fork-stop-run.js"
import { compileWat } from "./fixtures/preview1-runtime.js"
import {
  InProcessOwnerWorker,
  noDescriptors,
  pipeFreeOwnerHost,
  portedFilesystem,
} from "./owner-page-helpers.js"
import { testCap } from "./subprocess-caps.js"
import { createTestVfsIdentity } from "./vfs-test-fs.js"

const directory = process.env.WAFFLE_CONTINUATION_FIXTURES
const workers = {
  fs: new URL("../browser/fs-worker.ts", import.meta.url).href,
  notification: new URL("../browser/notification-worker.ts", import.meta.url).href,
  processOwner: new URL("../browser/process-owner-worker.ts", import.meta.url).href,
  preview1: new URL("../browser/preview1-worker.ts", import.meta.url).href,
}
const Fault = { CONSTRUCT: "construct", POST: "post", GROW: "grow" } as const
type Fault = (typeof Fault)[keyof typeof Fault]

/** Only alter the restored child's bootstrap, never the source instance. */
function launchProbe(point: Fault) {
  let restoring = false
  let calls = 0
  const cause = new RangeError(`failed at ${point}`)
  function preview1() {
    if (!restoring) return new Worker(workers.preview1, { type: "module" })
    if (point === Fault.CONSTRUCT) {
      calls++
      throw cause
    }
    const worker = new Worker(workers.preview1, { type: "module" })
    const send = worker.postMessage.bind(worker)
    worker.postMessage = (
      request: RuntimeWorkerRequest,
      transfer?: Transferable[] | StructuredSerializeOptions,
    ) => {
      const snapshot = request.continuation?.restore?.snapshot
      if (!Array.isArray(transfer)) return send(request, transfer)
      if (!snapshot) return send(request, transfer)
      calls++
      if (point === Fault.POST) throw cause
      // One extra page exceeds the fixed module's maximum. The real memory.grow must fail.
      const captured = snapshot.memory!
      if (captured.kind === CapturedMemoryKind.SPARSE) {
        snapshot.memory = { ...captured, totalBytes: captured.totalBytes + PAGE_BYTES }
        send(request, transfer)
        return
      }
      const original = captured.data
      const extended = new ArrayBuffer(original.byteLength + PAGE_BYTES)
      new Uint8Array(extended).set(new Uint8Array(original))
      snapshot.memory = { ...captured, totalBytes: extended.byteLength, data: extended }
      send(
        request,
        transfer.map((buffer) => (buffer === original ? extended : buffer)),
      )
    }
    return worker
  }
  return {
    preview1,
    calls: () => calls,
    construct: () => {
      restoring = true
    },
    message: cause.message,
  }
}

async function verify(point: Fault, host: ContinuationHost) {
  const probe = launchProbe(point)
  const growth = point === Fault.GROW
  const input = host.fixtures["arena-refused"]!
  const source = growth ? { ...host, source: input.bytes, prepared: input.receipt } : host
  const check = stopCase(
    point,
    async (run) => {
      const command = await run.launch(
        Guest.HOOKS,
        { construct: probe.construct },
        growth ? "ENOMEM" : "EAGAIN",
      )
      await run.success(command, Guest.HOOKS)
      expect(probe.calls()).toBe(1)
      const reason = run.reason(run.begun[0]!)
      if (growth) expect(reason).toContain("RangeError")
      else expect(reason).toContain(probe.message)
    },
    ABORTED,
    { runtime: { workers: { ...workers, preview1: probe.preview1 } } },
  )
  await check.run(source)
}

function loadHost() {
  return loadContinuationHost(
    workers,
    async (file) => new Uint8Array(await Bun.file(join(directory!, file)).arrayBuffer()),
  )
}

function recordingWorker(probes: boolean[]) {
  return class extends Worker {
    override postMessage(
      request: RuntimeWorkerRequest,
      transfer?: Transferable[] | StructuredSerializeOptions,
    ) {
      if (request.continuation) probes.push(Boolean(request.continuation.probe))
      if (Array.isArray(transfer)) return super.postMessage(request, transfer)
      super.postMessage(request, transfer)
    }
  }
}

test.skipIf(!directory)(
  "installing and removing probes affects only the observed fork on one runtime",
  async () => {
    const probes: boolean[] = []
    const PreviewWorker = recordingWorker(probes)
    const preview1 = () => new PreviewWorker(workers.preview1, { type: "module" })
    let observed = 0
    const capture = () => {
      observed++
    }
    await withContinuation(
      await loadHost(),
      async (runtime) => {
        const run = () =>
          runtime.run(CONTINUATION_PATH, [Guest.HOOKS], { deadlineMs: CONTINUATION_DEADLINE_MS })
        assertContinuationSuccess(Guest.HOOKS, await run())
        const uninstall = await installContinuationHooks(runtime, { capture })
        assertContinuationSuccess(Guest.HOOKS, await run().finally(uninstall))
        assertContinuationSuccess(Guest.HOOKS, await run())
      },
      { workers: { ...workers, preview1 } },
    )
    expect(observed).toBe(1)
    // Each command posts once for the parent and once for the restored child.
    expect(probes).toEqual([false, false, true, true, false, false])
  },
  testCap(3, CONTINUATION_DEADLINE_MS),
)

describe.skipIf(!directory)("restore errno at the failing operation", () => {
  for (const point of Object.values(Fault))
    test(point, async () => verify(point, await loadHost()), testCap(2, CONTINUATION_DEADLINE_MS))
})

const ControlFault = {
  ADMISSION: "admission",
  UNSENT: "unsent",
  AMBIGUOUS_PROVEN: "ambiguous-proven",
  AMBIGUOUS_UNPROVEN: "ambiguous-unproven",
} as const
type ControlFault = (typeof ControlFault)[keyof typeof ControlFault]

/** Minimal valid Wasm module with one defined 1-page memory (min=1, max=1). */
const onePageModule = new WebAssembly.Module(
  new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 5, 4, 1, 1, 1, 1]),
)

// Shared memory requires a validated initializer and groups require a link plan. Exercise the
// launcher's independent checks with an otherwise eligible module, including on restore.
test("shared continuation requires a supervised initializer on the prepared module", () => {
  preparedContinuations.add(onePageModule)
  const context = { module: onePageModule, interruptible: true }
  const options = {
    [preview1Launch]: true as const,
    worker: workers.preview1,
    request: { ...context, args: [], env: {} },
  }
  expect(supportsContinuation(options, false, context)).toBe(true)
  expect(supportsContinuation(options, false)).toBe(true)
  expect(supportsContinuation(options, true, context)).toBe(false)
  expect(supportsContinuation({ ...options, memoryGroup: "new" }, false, context)).toBe(false)
  expect(supportsContinuation(options, false, { ...context, interruptible: false })).toBe(false)
  const other = new WebAssembly.Module(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0))
  expect(supportsContinuation(options, false, { ...context, module: other })).toBe(false)
})

function buildRestoreOwnerWorker(mode: ControlFault) {
  const inner = new InProcessOwnerWorker()
  const nativePost = inner.postMessage.bind(inner)
  let capturedControl: SharedArrayBuffer | undefined
  let closeListener: ((event: Pick<Event, "isTrusted">) => void) | undefined
  const send = (message: OwnerControlMessage) => {
    if (message.type === OwnerControlType.IMAGE && message.restore) {
      capturedControl = message.restore.control
      if (mode !== ControlFault.ADMISSION) throw new Error(`register failed (${mode})`)
    }
    nativePost(message)
  }
  if (mode === ControlFault.UNSENT) registerSendOrThrowPost(send)
  inner.postMessage = send

  if (mode === ControlFault.AMBIGUOUS_UNPROVEN) {
    const unprovenWorker = {
      get onmessage() {
        return inner.onmessage
      },
      set onmessage(fn: ((event: MessageEvent) => void) | null) {
        inner.onmessage = fn
      },
      get onerror() {
        return inner.onerror
      },
      set onerror(fn: ((event: ErrorEvent) => void) | null) {
        inner.onerror = fn
      },
      postMessage: send,
      terminate: () => inner.terminate(),
    }
    return {
      worker: unprovenWorker as unknown as Worker,
      capturedControl: () => capturedControl,
      finishExit: () => {},
    }
  }

  if (mode === ControlFault.AMBIGUOUS_PROVEN) {
    inner.addEventListener = (
      type: string,
      listener: (event: Pick<Event, "isTrusted">) => void,
    ) => {
      if (type === "close") closeListener = listener
    }
    inner.terminate = () => {
      inner.terminated = true
      inner.service.stop()
    }
  }

  return {
    worker: inner as unknown as Worker,
    capturedControl: () => capturedControl,
    finishExit: () => closeListener?.({ isTrusted: true }),
  }
}

async function runRestoreControlCase(mode: ControlFault) {
  preparedContinuations.add(onePageModule)
  const platform =
    mode === ControlFault.ADMISSION
      ? declareSharedMemoryPlatform({
          kind: "bounded",
          budgetBytes: bytes(PAGE_BYTES - 1),
          counts: { fixedBuffer: true, sharedMemory: true, privateMemory: true },
        })
      : defaultSharedMemoryPlatform
  const ledger = new SharedMemoryLedger(platform)
  const reservations = ledger.openRuntime(platform)
  const identities = new ProcessIdentityAllocator()
  const table = new ProcessTable(identities)
  const registry = new ExecutableRegistry()
  const ports: MessagePort[] = []
  const vfsHolds = new Map<number, { release(): void }>()
  const baseFs = portedFilesystem(ports)
  const filesystem = {
    ...baseFs,
    connect(identity: Parameters<typeof baseFs.connect>[0], parkHold?: { release(): void }) {
      if (parkHold) vfsHolds.set(identity.contextKey, parkHold)
      return baseFs.connect(identity)
    },
    revoke(identity: Parameters<typeof baseFs.revoke>[0]) {
      baseFs.revoke(identity)
      vfsHolds.get(identity.contextKey)?.release()
      vfsHolds.delete(identity.contextKey)
    },
  }
  const ownerHarness = buildRestoreOwnerWorker(mode)
  const ownerHost = new ProcessOwnerHost({
    bootEpochNs: bootEpochNs(),
    ...pipeFreeOwnerHost,
    worker: () => ownerHarness.worker,
    allocate: (length) => new SharedArrayBuffer(length),
    allocateGrowable: (initial, maximum) =>
      new SharedArrayBuffer(initial, { maxByteLength: maximum }),
    launch() {},
    fault() {},
  })
  const job = identities.job()
  const rootTransport = createWorkerProcessTransport({
    pid: identities.pid(),
    job,
    identity: identities.buffer,
  })
  const rootFs = createTestVfsIdentity()
  rootTransport.data = {
    filesystem: rootFs,
    pipeRegistry: new PipePublicationRegistry().handle(),
  }
  const rootKey = ownerHost.registerRoot(rootTransport, rootFs)
  ownerHost.registerImage(rootKey, rootTransport, rootFs)
  const childTransport = createWorkerProcessTransport({
    pid: identities.pid(),
    job,
    identity: identities.buffer,
  })
  const childFs = createTestVfsIdentity()
  childTransport.data = {
    filesystem: childFs,
    pipeRegistry: new PipePublicationRegistry().handle(),
  }
  const transport = new WorkerProcessBroker({
    supervisor: () => Promise.reject(new Error("unused")),
    codec: noDescriptors,
  })
  const terminalOutputs = new TerminalOutputs(
    { table },
    () => false,
    () => {},
  )
  const pipes = new WorkerPipeBroker({
    allocateShared: (length) => new SharedArrayBuffer(length),
  })
  const imageHost: Partial<ImageHost> = {
    suspended: () => false,
    processOwnerImage: (t, fs, extra) =>
      ownerHost.registerImage(rootKey, t, fs, undefined, undefined, extra),
    retireProcessOwnerImage: (key) => ownerHost.retireImage(key),
    processOwnerImageStopped: (key, proven) => ownerHost.imageStopped(key, proven),
    report() {},
  }
  const companions = new CompanionModuleCache({ reservations })
  const images = new ProcessImages(
    { table, filesystem, registry, reservations },
    {
      bootEpochNs: bootEpochNs(),
      transport,
      workers: new ReadyWorkerPool(),
      pipes,
      pipeReturns: new PipeReturns(),
      rootDirectories: {} as RootDirectories,
      sharedGuests: new SharedMemoryHost(reservations, () => {}, {
        set: setTimeout,
        clear: clearTimeout,
      }),
      companions,
      terminalOutputs,
      admission: {} as SenderAdmission,
      commands: new CommandScopes(),
      signals: { registerPark: () => () => {} },
      hostIdentity: null,
    },
    imageHost as ImageHost,
  )
  const executable = {
    kind: "module" as const,
    module: onePageModule,
    interruptible: true,
    adapter: {} as never,
    execution: {} as never,
  }
  const parentChild = {
    context: { request: { executable }, job },
    continuation: {
      [preview1Launch]: true,
      request: { module: onePageModule, interruptible: true },
    },
  } as unknown as RestoreLaunch["parent"]
  const failed =
    Promise.withResolvers<Extract<RestoreControlMessage, { kind: typeof RestoreStep.FAILED }>>()
  const launcher = new RestoreLauncher({
    images: {
      restoreParent: () => parentChild,
      reserveRestore: () => {
        throw new Error("unexpected shared admission")
      },
      prepareRestore: (launch) => images.prepareRestore(launch),
    },
    receipts: {
      prepareRestore: async () =>
        ({
          transport: childTransport,
          egress: undefined,
          rollback: async () => {},
        }) as unknown as Awaited<ReturnType<SpawnReceipts["prepareRestore"]>>,
    },
    companions,
    send(event) {
      if (event.kind === RestoreStep.FAILED) failed.resolve(event)
    },
    report: failed.reject,
  })
  const attempt = {
    root: rootKey,
    rootPid: rootTransport.pid,
    parentPid: rootTransport.pid,
    pid: childTransport.pid,
    sourceImage: 1,
    generation: childTransport.generation,
    id: 1,
    contextKey: childFs.contextKey,
    attachment: false,
  }
  return {
    reservations,
    ownerHost,
    ownerHarness,
    launcher,
    failed,
    attempt,
    ports,
    async dispose() {
      ownerHarness.finishExit()
      await launcher.dispose()
      ownerHost.dispose()
      for (const port of ports) port.close()
      reservations.dispose()
    },
  }
}

test("admission refusal before control allocation leaks no control buffer", async () => {
  const run = await runRestoreControlCase(ControlFault.ADMISSION)
  try {
    await run.launcher.receive({ kind: RestoreStep.BEGIN, attempt: run.attempt })
    await run.launcher.receive({
      kind: RestoreStep.PREPARE,
      attempt: run.attempt,
      payload: {} as RestorePayload,
    })
    const failure = await run.failed.promise
    expect(failure.errno).toBe(ProcessErrno.NOMEM)
    expect(run.ownerHarness.capturedControl()).toBeUndefined()
    expect(
      run.reservations.snapshot().holders.filter((holder) => holder.label === "control"),
    ).toEqual([])
  } finally {
    await run.dispose()
  }
})

test("known-unsent registerImage throw refunds restore control immediately", async () => {
  const run = await runRestoreControlCase(ControlFault.UNSENT)
  try {
    await run.launcher.receive({ kind: RestoreStep.BEGIN, attempt: run.attempt })
    await run.launcher.receive({
      kind: RestoreStep.PREPARE,
      attempt: run.attempt,
      payload: {} as RestorePayload,
    })
    await run.failed.promise
    const control = run.ownerHarness.capturedControl()
    expect(control).toBeDefined()
    expect(run.reservations.charge("control", control!)?.charged).toBe(false)
    expect(run.reservations.snapshot().debtBytes).toBe(0)
  } finally {
    await run.dispose()
  }
})

test("ambiguous registerImage throw holds restore control until proven owner exit", async () => {
  const run = await runRestoreControlCase(ControlFault.AMBIGUOUS_PROVEN)
  try {
    await run.launcher.receive({ kind: RestoreStep.BEGIN, attempt: run.attempt })
    await run.launcher.receive({
      kind: RestoreStep.PREPARE,
      attempt: run.attempt,
      payload: {} as RestorePayload,
    })
    await run.failed.promise
    const control = run.ownerHarness.capturedControl()
    expect(control).toBeDefined()
    // Owner exit is still unproven: control must remain charged while the owner may map it.
    expect(run.reservations.charge("control", control!)?.charged).toBe(true)
    run.ownerHarness.finishExit()
    expect(run.reservations.charge("control", control!)?.charged).toBe(false)
    expect(run.reservations.snapshot().debtBytes).toBe(0)
  } finally {
    await run.dispose()
  }
})

test("ambiguous registerImage throw turns restore control into permanent debt when exit proof fails", async () => {
  const run = await runRestoreControlCase(ControlFault.AMBIGUOUS_UNPROVEN)
  try {
    await run.launcher.receive({ kind: RestoreStep.BEGIN, attempt: run.attempt })
    await run.launcher.receive({
      kind: RestoreStep.PREPARE,
      attempt: run.attempt,
      payload: {} as RestorePayload,
    })
    await run.failed.promise
    const control = run.ownerHarness.capturedControl()
    expect(control).toBeDefined()
    expect(run.reservations.charge("control", control!)?.charged).toBe(true)
    const debtControls = run.reservations
      .snapshot()
      .holders.filter(
        (holder) =>
          holder.label === "control" &&
          holder.state === ChargeState.Debt &&
          holder.declaredBytes === Int32Array.BYTES_PER_ELEMENT,
      )
    expect(debtControls).toHaveLength(1)
    expect(run.reservations.snapshot().debtBytes).toBeGreaterThanOrEqual(
      Int32Array.BYTES_PER_ELEMENT,
    )
  } finally {
    await run.dispose()
  }
})

test("pre-ready restore failure posts unmarked RESTORE_FAILED before flipping control", async () => {
  const control = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)
  const parkLane = new SharedArrayBuffer(PARK_LANE_BYTES)
  const fault = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)
  const posted: RuntimeWorkerMessage[] = []
  const command = new CommandContinuation(
    {
      module: onePageModule,
      parkLane,
      processOwner: { fault },
    } as unknown as RuntimeWorkerRequest,
    (message) => posted.push(message),
  )
  await restoreCommand(
    command,
    {
      control,
      snapshot: {
        id: 7,
        arena: 0,
        top: 0,
        topChunk: 0,
        memory: {
          kind: CapturedMemoryKind.DENSE,
          totalBytes: PAGE_BYTES,
          data: new ArrayBuffer(PAGE_BYTES),
        },
        generation: 1,
        rooted: "invalid" as unknown as boolean,
      },
    },
    () => {},
  )
  expect(Atomics.load(new Int32Array(control), 0)).toBe(0)
  expect(posted).toEqual([
    {
      type: WorkerMessageType.RESTORE_FAILED,
      id: 7,
      errno: EAGAIN,
      message: expect.stringContaining(ForkError.Protocol),
      marked: false,
    },
  ])
})

function buildRestoreArenaMemory(generation: number): {
  readonly memory: ArrayBuffer
  readonly arena: number
  readonly top: number
  readonly topChunk: number
} {
  const { header, chunk, record, static_arena: region } = ContinuationAbi
  const arena = 0
  const firstChunk = arena + header.bytes
  const capacity = region.bytes - header.bytes
  const top = firstChunk + chunk.bytes + record.trailer_bytes
  const memory = new ArrayBuffer(region.bytes)
  const view = new DataView(memory)
  view.setUint32(arena + header.magic, ContinuationAbi.arena_magic, true)
  view.setUint32(arena + header.abi_revision, ContinuationAbi.abi_revision, true)
  view.setUint32(arena + header.generation, generation, true)
  view.setUint32(arena + header.first_chunk_base, firstChunk, true)
  view.setUint32(arena + header.first_chunk_capacity, capacity, true)
  view.setUint32(arena + header.top, top, true)
  view.setUint32(arena + header.top_chunk_base, firstChunk, true)
  view.setUint32(firstChunk + chunk.capacity, capacity, true)
  return { memory, arena, top, topChunk: firstChunk }
}

async function compileResumeProbeModule(): Promise<WebAssembly.Module> {
  const { imports, exports: runner } = ContinuationAbi
  const bytes = await compileWat(
    "restore-control-probe.wat",
    `(module
      (import "${imports.host_module}" "${imports.fork_resume}" (func $resume (result i32)))
      (import "probe" "after_resume" (func $after_resume))
      (memory (export "memory") 1)
      (func (export "${runner.state}") (result i32) i32.const 0)
      (func (export "${runner.arena}") (result i32) i32.const 0)
      (func (export "${runner.rewind}") (param i32))
      (func (export "${runner.root}")
        (drop (call $resume))
        (call $after_resume)))`,
  )
  return new WebAssembly.Module(bytes)
}

/** A restored fork child up to its grant. `activating` runs before the bind, `resumed` is the guest. */
async function restoreProbe(
  activating: (checkControl: () => void, control: SharedArrayBuffer) => void,
  resumed: () => void,
) {
  const module = await compileResumeProbeModule()
  const control = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)
  const parkLane = new SharedArrayBuffer(PARK_LANE_BYTES)
  const fault = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)
  Atomics.store(new Int32Array(parkLane), ParkLaneWord.PERMIT, PermitState.GRANTED)
  const posted: RuntimeWorkerMessage[] = []
  const command = new CommandContinuation(
    {
      module,
      parkLane,
      processOwner: { fault },
    } as unknown as RuntimeWorkerRequest,
    (message) => posted.push(message),
  )
  const stubWasi = {
    [resumeCommand]: () => {},
    descriptors: { superviseKernelWaits: () => {} },
    state: { opts: { fs: {} } },
  } as never
  const activate = (instance: WebAssembly.Instance, checkControl: () => void) => {
    activating(checkControl, control)
    command.bind(instance, {
      wasi: stubWasi,
      client: {} as never,
      dispatcher: {} as never,
      imports: { probe: { after_resume: resumed } },
      checkActive: () => {},
    })
  }
  const { memory: rawMemory, ...arenaFields } = buildRestoreArenaMemory(1)
  const source = {
    control,
    snapshot: {
      id: 9,
      ...arenaFields,
      memory: {
        kind: CapturedMemoryKind.DENSE,
        totalBytes: rawMemory.byteLength,
        data: rawMemory,
      },
      generation: 1,
      rooted: false,
    },
  }
  return { restoring: restoreCommand(command, source, activate), posted }
}

async function verifyPostGrantControlFailure(checkInsideActivate: boolean) {
  let resumedGuest = false
  let continuedAfterCheck = false
  const { restoring, posted } = await restoreProbe(
    (checkControl, control) => {
      Atomics.store(new Int32Array(control), 0, EAGAIN)
      if (!checkInsideActivate) return
      checkControl()
      continuedAfterCheck = true
    },
    () => {
      resumedGuest = true
    },
  )
  await expect(restoring).rejects.toThrow(new ContinuationFailure(ForkError.Activation))
  expect(continuedAfterCheck).toBe(false)
  expect(resumedGuest).toBe(false)
  expect(posted).toEqual([{ type: WorkerMessageType.RESTORE_READY, id: 9 }])
}

for (const place of ["activates", "runs on"] as const)
  test(`a fork child whose stack ends while it ${place} ends by SIGSEGV`, async () => {
    const overflow = () => {
      throw new RangeError("Maximum call stack size exceeded.")
    }
    const ignore = () => {}
    const { restoring } = await restoreProbe(
      place === "activates" ? overflow : ignore,
      place === "activates" ? ignore : overflow,
    )
    const error = await restoring.catch((thrown: unknown) => thrown)
    expect(guestOutcome(error)).toEqual(new GuestFault(Signal.SIGSEGV))
  })

for (const checkInsideActivate of [true, false]) {
  test(`post-grant restore control failure aborts activation before resuming guest code (checkInsideActivate=${checkInsideActivate})`, () =>
    verifyPostGrantControlFailure(checkInsideActivate))
}

test("hidden threaded Start rejects an unfinished guard, waits, effects and cancellation", async () => {
  const guard = { address: PAGE_BYTES, complete: 2 }
  const initialized = guard.complete
  for (const [word, call, cancelled, expected] of [
    [1, "poll", false, ForkError.Protocol],
    [initialized, "poll", true, ForkError.Lost],
    [initialized, "wait", false, ForkError.Closed],
    [initialized, "write", false, ForkError.Closed],
  ] as const) {
    const bytes = await compileWat(
      "hidden-start.wat",
      `(module
      (import "env" "memory" (memory 2 2 shared))
      (import "runtime_proc" "__waffle_fatal" (func $poll (result i32)))
      (import "runtime_proc" "__waffle_wait32" (func $wait (result i32)))
      (import "wasi_snapshot_preview1" "fd_write" (func $write (result i32)))
      (start $init)
      (func $init (drop (call $${call})) unreachable))`,
    )
    const sharedMemory = new WebAssembly.Memory({ initial: 2, maximum: 2, shared: true })
    const { memory, ...cursor } = buildRestoreArenaMemory(1)
    new Uint8Array(sharedMemory.buffer).set(new Uint8Array(memory))
    Atomics.store(new Int32Array(sharedMemory.buffer, guard.address, 1), 0, word)
    const parkLane = allocateSharedControl(PARK_LANE_BYTES)
    if (cancelled) Atomics.store(new Int32Array(parkLane), ParkLaneWord.PERMIT, PermitState.REVOKED)
    const request = {
      module: new WebAssembly.Module(bytes),
      sharedMemory,
      threaded: true,
      parkLane,
      processOwner: { fault: allocateSharedControl(Int32Array.BYTES_PER_ELEMENT) },
    } as unknown as RuntimeWorkerRequest
    const posted: RuntimeWorkerMessage[] = []
    const command = new CommandContinuation(request, (data) => posted.push(data))
    await restoreCommand(
      command,
      {
        control: allocateSharedControl(Int32Array.BYTES_PER_ELEMENT),
        snapshot: { ...cursor, id: 1, generation: 1, rooted: true },
        shared: { guard },
      },
      () => {
        throw new Error("unexpected activation")
      },
    )
    expect(posted).toHaveLength(1)
    expect(posted[0]).toMatchObject({
      type: WorkerMessageType.RESTORE_FAILED,
      message: expect.stringContaining(expected),
      marked: false,
    })
  }
})
