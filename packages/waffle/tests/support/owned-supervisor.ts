// A supervisor fed by the in-process process owner, for supervisor tests. Children reach the
// table the way production admits them: the owner commits the directory row and the page adopts
// it with `reserveAdmittedSpawn`.
import { DescriptorTable } from "../../core/descriptors.js"
import { controlLoad } from "../../proc/control.js"
import {
  directoryProcesses,
  findDirectoryJob,
  findDirectoryProcess,
  directoryJobIdentity,
  type DirectoryHandle,
} from "../../proc/directory.js"
import { epochAdmits } from "../../proc/directory/arbiter.js"
import { ProcessOwnerService } from "../../proc/owner/service.js"
import { OwnerPageType } from "../../proc/owner/message-types.js"
import { FIRST_IMAGE_GENERATION } from "../../proc/types.js"
import type { ProcessIdentityAllocator } from "../../proc/identity.js"
import { publishHostSpawn } from "../../proc/owner/host-spawn.js"
import { SignalClaim } from "../../proc/signals.js"
import { ProcessSupervisor } from "../../proc/supervisor.js"
import type { SupervisorOptions } from "../../proc/supervisor/helpers.js"
import { SpawnFinalizer } from "../../proc/supervisor/spawn-finalizer.js"
import { ProcessTable } from "../../proc/table.js"
import type { AdmittedSpawnReservation, SpawnRequest } from "../../proc/types.js"
import { WorkerProcessBroker } from "../../proc/worker-broker.js"
import {
  createWorkerProcessTransport,
  WorkerProcessClient,
  workerProcessState,
  type WorkerProcessTransport,
} from "../../proc/worker-client.js"
import {
  createOwnerHarness,
  type OwnerHarnessOptions,
  type OwnerHarness,
} from "../owner-harness.js"

const unusedCodec = {
  export(): never {
    throw new Error("unused export")
  },
  import(): never {
    throw new Error("unused import")
  },
  discard() {},
}

/** One directory root, its process owner and the spawns made under it. */
interface OwnedRoot {
  readonly root: number
  readonly owner: OwnerHarness
  /** Spawn through the owner as `parentPid` and wait until the page admitted the child. */
  spawn(spec: SpawnRequest, parentPid?: number): Promise<number>
  /**
   * Spawn through the owner as `parentPid` and return once the owner committed the child. With
   * `owner.hold()` the page admits it only at `owner.deliver()`.
   */
  publish(spec: SpawnRequest, parentPid?: number): Promise<number>
  transport(pid: number): WorkerProcessTransport
}

export interface OwnedSupervisor extends OwnedRoot {
  readonly supervisor: ProcessSupervisor
  /** Another directory root in the same table, with its own process owner. */
  addRoot(capacity?: number, options?: RootOptions): OwnedRoot
  drainSignals(): Promise<void>
  /** Idempotent, so a test's cleanup list can hold it beside an explicit call. */
  dispose(): void
}

/**
 * The process modules the supervisor, broker and clients come from. A test on an isolated
 * process graph passes that graph's modules, so every outcome operation goes through its seams.
 */
export interface ProcessRealm {
  readonly ProcessSupervisor: typeof ProcessSupervisor
  readonly ProcessTable: typeof ProcessTable
  readonly ProcessOwnerService: typeof ProcessOwnerService
  readonly epochAdmits: typeof epochAdmits
  readonly WorkerProcessBroker: typeof WorkerProcessBroker
  readonly WorkerProcessClient: typeof WorkerProcessClient
  readonly createWorkerProcessTransport: typeof createWorkerProcessTransport
  readonly workerProcessState: typeof workerProcessState
  readonly publishHostSpawn: typeof publishHostSpawn
  readonly controlLoad: typeof controlLoad
  readonly directoryJobIdentity: typeof directoryJobIdentity
}
const mainRealm: ProcessRealm = {
  ProcessSupervisor,
  ProcessTable,
  ProcessOwnerService,
  epochAdmits,
  WorkerProcessBroker,
  WorkerProcessClient,
  createWorkerProcessTransport,
  workerProcessState,
  publishHostSpawn,
  controlLoad,
  directoryJobIdentity,
}

/** A directory root in the supervisor's table, adopted by the page broker. */
function adoptRoot(
  realm: ProcessRealm,
  supervisor: ProcessSupervisor,
  broker: WorkerProcessBroker,
  identities: ProcessIdentityAllocator,
  capacity: number,
): WorkerProcessTransport {
  const transport = realm.createWorkerProcessTransport({ identity: identities.buffer, capacity })
  const state = realm.workerProcessState(transport)
  supervisor.createRoot({
    pid: transport.pid,
    job: state.job,
    observation: transport,
    ...state.signals,
  })
  broker.adoptRoot(transport)
  return transport
}

/** The process modules of an isolated process graph (`tests/fixtures/isolated-process.ts`). */
export function isolatedRealm(isolated: { load<T>(name: string): T }): ProcessRealm {
  const clients = isolated.load<typeof import("../../proc/worker-client.js")>("worker-client")
  return {
    ProcessSupervisor:
      isolated.load<typeof import("../../proc/supervisor.js")>("supervisor").ProcessSupervisor,
    ProcessTable: isolated.load<typeof import("../../proc/table.js")>("table").ProcessTable,
    ProcessOwnerService:
      isolated.load<typeof import("../../proc/owner/service.js")>("owner/service")
        .ProcessOwnerService,
    epochAdmits:
      isolated.load<typeof import("../../proc/directory/arbiter.js")>("directory/arbiter")
        .epochAdmits,
    WorkerProcessBroker:
      isolated.load<typeof import("../../proc/worker-broker.js")>("worker-broker")
        .WorkerProcessBroker,
    WorkerProcessClient: clients.WorkerProcessClient,
    createWorkerProcessTransport: clients.createWorkerProcessTransport,
    workerProcessState: clients.workerProcessState,
    publishHostSpawn:
      isolated.load<typeof import("../../proc/owner/host-spawn.js")>("owner/host-spawn")
        .publishHostSpawn,
    controlLoad: isolated.load<typeof import("../../proc/control.js")>("control").controlLoad,
    directoryJobIdentity:
      isolated.load<typeof import("../../proc/directory.js")>("directory").directoryJobIdentity,
  }
}

type FixtureOptions = Pick<SupervisorOptions, "registry" | "launch"> & Partial<SupervisorOptions>
type RootOptions = Omit<OwnerHarnessOptions, "broker" | "root" | "service">
interface Attachment {
  root: WorkerProcessTransport
  broker: WorkerProcessBroker
  owner: OwnerHarness
}

function participates({ root }: Attachment, job: number) {
  if (findDirectoryJob(root.directory, job)) return true
  for (const row of directoryProcesses(root.directory)) if (row.job === job) return true
  return false
}

function signalDelivery(
  supervisor: () => ProcessSupervisor,
  onError: SupervisorOptions["onError"],
) {
  const pending = new Set<Promise<void>>()
  type Result = ReturnType<OwnerHarness["signalPid"]>
  function observe(reply: Awaited<Result>, signal: number) {
    if (reply.type !== OwnerPageType.SIGNAL_RESULT) throw new Error("unexpected signal reply")
    for (const target of reply.pids) {
      // An earlier exit listener can reap a peer. Held children consume the outcome at admission.
      if (supervisor().get(target)) supervisor().observeSignal(target, signal)
    }
  }
  function report(owner: OwnerHarness, error: unknown) {
    owner.errors.push(error)
    onError(error)
  }
  function publish(roots: Attachment[], send: (owner: OwnerHarness) => Result, signal: number) {
    const results: { owner: OwnerHarness; reply: Result }[] = []
    for (const { owner } of roots) {
      try {
        results.push({ owner, reply: send(owner) })
      } catch (error) {
        report(owner, error)
      }
    }
    // Publish to the whole job before even a synchronous exit listener can run.
    for (const { owner, reply } of results) {
      if (!(reply instanceof Promise)) {
        observe(reply, signal)
        continue
      }
      const done = reply
        .then((result) => observe(result, signal))
        .catch((error) => report(owner, error))
        .finally(() => pending.delete(done))
      pending.add(done)
    }
  }
  async function drainSignals() {
    while (pending.size) await Promise.all(pending)
  }
  return { publish, drainSignals }
}

/** Physical image registration is lazy for the source: most tests only need a page channel. */
function execLifecycle(
  options: FixtureOptions,
  attachment: (pid: number) => Attachment,
  realm: ProcessRealm,
) {
  const stop = options.stopImage ?? (async () => {})
  const successors = new Map<number, { generation: number; contextKey: number }>()
  function transport(pid: number) {
    const { broker, owner } = attachment(pid)
    return broker.get(pid) ?? owner.transport(pid)
  }
  return {
    commitReplacement(pid, generation, _resolved, caller) {
      const { owner } = attachment(pid)
      const source = transport(pid)
      const state = realm.workerProcessState(source)
      const key =
        owner.launchedImageKey(pid, generation) ??
        owner.registerLaunchedImage(source, generation, realm.controlLoad(state.context)).key
      return {
        rollback() {},
        sealed: () => !realm.epochAdmits(state.signals.arbiter, state.imageAdmission, generation),
        seal: () => owner.sealExec(source.slot, pid, generation, caller?.key ?? key),
        stopSiblings: async () => {},
      }
    },
    async stopImage(pid, generation, signal) {
      await stop(pid, generation, signal)
      const { owner } = attachment(pid)
      const key = owner.launchedImageKey(pid, generation)
      if (key === undefined) throw new Error(`missing launched image for ${pid}`)
      owner.retireAndStopImage(key)
    },
    async commitExec(pid, generation, guest) {
      const { owner, broker } = attachment(pid)
      const successor = broker.execSuccessor(pid) ?? transport(pid)
      const contextKey = owner.allocateContextKey()
      const fatal = await owner.commitExec(successor.slot, pid, generation, contextKey, guest)
      if (guest && !fatal) successors.set(pid, { generation: generation + 1, contextKey })
      return fatal
    },
    launch(context) {
      const { pid, generation } = context
      const successor = successors.get(pid)
      if (generation > FIRST_IMAGE_GENERATION && successor?.generation === generation) {
        successors.delete(pid)
        attachment(pid).owner.registerLaunchedImage(
          transport(pid),
          generation,
          successor.contextKey,
        )
      }
      return options.launch(context)
    },
  } satisfies Required<
    Pick<SupervisorOptions, "commitReplacement" | "stopImage" | "commitExec" | "launch">
  >
}

/** Start empty so external roots and caller-owned brokers retain their own PID and directory. */
export function createWiredSupervisor(options: FixtureOptions, realm: ProcessRealm = mainRealm) {
  const table = options.table ?? new realm.ProcessTable()
  const roots = new Map<number, Attachment>()
  const disposers: (() => void)[] = []
  function attachment(pid: number): Attachment {
    const known = roots.get(table.get(pid)?.rootPid ?? pid)
    if (known) return known
    for (const entry of roots.values()) if (findDirectoryProcess(entry.root, pid)) return entry
    throw new Error(`no owner for pid ${pid}`)
  }

  const onError = options.onError ?? (() => {})
  const { publish, drainSignals } = signalDelivery(() => supervisor, onError)
  const exec = execLifecycle(options, attachment, realm)
  const wired: Required<SupervisorOptions> = {
    table,
    registry: options.registry,
    launch: exec.launch,
    launchCommand:
      options.launchCommand ??
      (() => {
        throw new Error("unexpected command launch")
      }),
    commandGraphics: options.commandGraphics ?? (() => undefined),
    commandPrograms: options.commandPrograms ?? (() => undefined),
    assertProgramsCoherent: options.assertProgramsCoherent ?? (() => {}),
    startFailed: options.startFailed ?? (() => {}),
    canConfirmExit: options.canConfirmExit ?? (() => true),
    quiesce: options.quiesce ?? (() => {}),
    retire: options.retire ?? (() => {}),
    onError,
    imageResolved: options.imageResolved ?? (() => {}),
    staleImage: options.staleImage ?? (() => {}),
    replacementFailed: options.replacementFailed ?? (() => {}),
    reserveReplacement: options.reserveReplacement ?? (() => undefined),
    replacementRoom: options.replacementRoom ?? (() => undefined),
    commitReplacement: options.commitReplacement ?? exec.commitReplacement,
    stopImage: exec.stopImage,
    commitExec: options.commitExec ?? exec.commitExec,
    deliverSignal:
      options.deliverSignal ??
      ((pid, signal) =>
        publish([attachment(pid)], (owner) => owner.signalPid(pid, signal), signal)),
    deliverJobSignal:
      options.deliverJobSignal ??
      ((job, signal) =>
        publish(
          Array.from(roots.values()).filter((entry) => participates(entry, job)),
          (owner) => owner.signalJob(job, signal),
          signal,
        )),
  }
  const supervisor = new realm.ProcessSupervisor(wired)
  let broker: WorkerProcessBroker | undefined
  let disposed = false

  function attachRoot(
    root: WorkerProcessTransport,
    broker: WorkerProcessBroker,
    options: RootOptions = {},
  ) {
    if (roots.has(root.pid)) throw new Error(`root ${root.pid} already attached`)
    const owner = createOwnerHarness({
      ...options,
      service: realm.ProcessOwnerService,
      root,
      broker,
    })
    roots.set(root.pid, { root, broker, owner })
    return owner
  }
  function addRoot(capacity = 64, options?: RootOptions): OwnedRoot {
    broker ??= new realm.WorkerProcessBroker({
      supervisor: async () => supervisor,
      codec: unusedCodec,
    })
    const root = adoptRoot(realm, supervisor, broker, table.identities, capacity)
    const owner = attachRoot(root, broker, options)
    disposers.push(owner.dispose)
    return ownedRoot(realm, root, owner, disposers)
  }
  function dispose() {
    if (disposed) return
    disposed = true
    try {
      broker?.dispose()
      supervisor.dispose()
    } finally {
      while (disposers.length) disposers.pop()!()
    }
  }
  return { supervisor, attachRoot, addRoot, drainSignals, dispose }
}

function ownedRoot(
  realm: ProcessRealm,
  rootTransport: WorkerProcessTransport,
  owner: OwnerHarness,
  disposers: (() => void)[],
): OwnedRoot {
  const clients = new Map<number, WorkerProcessClient>()
  const descriptors: DescriptorTable[] = []
  disposers.push(() => {
    for (const table of descriptors) table.dispose()
  })
  const transport = (pid: number) =>
    pid === rootTransport.pid ? rootTransport : owner.transport(pid)
  const client = (pid: number, channel: OwnerHarness["channel"]): WorkerProcessClient => {
    const existing = clients.get(pid)
    if (existing) return existing
    const table = new DescriptorTable()
    descriptors.push(table)
    const created = new realm.WorkerProcessClient({
      signalClaim: SignalClaim.MAIN,
      transport: transport(pid),
      descriptors: table,
      codec: unusedCodec,
      postMessage: () => {},
      processOwner: channel(transport(pid)),
    })
    clients.set(pid, created)
    return created
  }
  function publish(spec: SpawnRequest, parentPid = rootTransport.pid) {
    const submit = (channel: OwnerHarness["channel"]) =>
      realm.publishHostSpawn(client(parentPid, channel), parentPid, spec)
    return owner.service ? submit(owner.channel) : owner.ready().then(submit)
  }
  return {
    root: rootTransport.pid,
    owner,
    transport,
    publish,
    async spawn(spec, parentPid = rootTransport.pid) {
      const pid = await publish(spec, parentPid)
      await owner.admitted(pid)
      return pid
    },
  }
}

export function ownedSupervisor(
  options: FixtureOptions,
  capacity = 64,
  realm: ProcessRealm = mainRealm,
): OwnedSupervisor {
  const wired = createWiredSupervisor(options, realm)
  return {
    ...wired,
    ...wired.addRoot(capacity),
    addRoot: (size = capacity, config) => wired.addRoot(size, config),
  }
}

/**
 * A root guest served the way a Worker guest is: its client is the ABI's service, and its
 * blocking `spawn` waits on a process owner that runs on its own Worker thread. A spawn returns
 * once the owner committed the child; `owner.admitted(pid)` waits for the page.
 */
export interface ThreadedRoot {
  readonly supervisor: ProcessSupervisor
  readonly root: number
  readonly owner: OwnerHarness
  drainSignals(): Promise<void>
  readonly client: WorkerProcessClient
  readonly descriptors: DescriptorTable
  /** Idempotent; throws the owner watchdog's record when a spawn hung. */
  dispose(): void
}

export async function threadedOwnedSupervisor(
  options: FixtureOptions,
  capacity = 64,
): Promise<ThreadedRoot> {
  const { supervisor, addRoot, drainSignals, dispose: close } = createWiredSupervisor(options)
  const { root, owner, transport } = addRoot(capacity, { thread: true })
  const descriptors = new DescriptorTable()
  const dispose = () => {
    descriptors.dispose()
    close()
  }
  try {
    const channel = await owner.ready()
    const client = new WorkerProcessClient({
      signalClaim: SignalClaim.MAIN,
      transport: transport(root),
      descriptors,
      codec: unusedCodec,
      postMessage: () => {},
      processOwner: channel(transport(root)),
    })
    return { supervisor, root, owner, client, descriptors, drainSignals, dispose }
  } catch (error) {
    dispose()
    throw error
  }
}

/**
 * Adopt a directory row a test reserved itself, with the values the page broker passes for an
 * owner's spawn: the row's identity, job, ancestry and signal cells, its shared job identity and
 * a finalizer. `reservation` overrides row values for refusal tests, and `realm` is the process
 * graph the supervisor and row come from.
 */
export function adoptDirectoryChild(
  supervisor: ProcessSupervisor,
  parentPid: number,
  request: SpawnRequest,
  transport: DirectoryHandle & AdmittedSpawnReservation["observation"],
  reservation: Partial<AdmittedSpawnReservation> = {},
  realm: ProcessRealm = mainRealm,
): number {
  const state = realm.workerProcessState(transport)
  const finalizer = new SpawnFinalizer({
    publishNativeReturn() {},
    settleStamp() {},
    untrack() {},
  })
  return supervisor.reserveAdmittedSpawn(
    parentPid,
    request,
    {
      pid: state.pid,
      processIdentity: state.processIdentity,
      observation: transport,
      job: state.job,
      controlParent: realm.controlLoad(state.controlParent),
      rootPid: state.rootPid,
      nativeReturn() {},
      ...state.signals,
      ...reservation,
    },
    realm.directoryJobIdentity(state),
    { finalizer, confirmDirect() {} },
  )
}
