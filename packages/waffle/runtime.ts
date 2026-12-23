import { memoizeLoad } from "./core/control/memoize-load.js"
import { retainOwnerSlots } from "./core/control/owner-slots.js"
import {
  commandDisposals,
  commandDisposalSignal,
  commandOwners,
  trustedLaunchers,
  runtimeInterpreterLaunchers,
  type CommandOwner,
} from "./browser/command-owner.js"
import { PageRuntimeOwner } from "./core/control/page-owner.js"
import { programFsOwners } from "./programs/fs-owner.js"
import { RuntimeService, serviceWorkerSource, type WorkerSource } from "./browser/worker/source.js"
import {
  createRuntimeTerminalShell,
  isRuntimeTerminal,
  lookupRuntimeTerminal,
  validateTerminalDimension,
  type OpenTerminalOptions,
  type RuntimeTerminal,
} from "./core/terminal-handle.js"
import { snapshotCommand } from "./proc/command-options.js"
import type { CommandResult, RunningCommand, SpawnCommandOptions } from "./proc/start-command.js"
import { preview1Workers, programLauncher } from "./programs/preview1.js"
import { ExecutableBindingStore } from "./proc/bindings.js"

export type {
  BootedTerminal,
  BootedTerminalReady,
  OpenTerminalOptions,
  RuntimeTerminal,
} from "./core/terminal-handle.js"
export { BootOutcomeKind, PowerAction } from "./core/control/boot-types.js"
export type { BootOptions, BootOutcome, BootedSystem } from "./runtime/boot-system.js"
export type { WorkerSource } from "./browser/worker/source.js"
export type { CommandResult, RunningCommand, SpawnCommandOptions } from "./proc/start-command.js"
import { installSharedControlAllocator } from "./memory/control.js"
import { defaultSharedMemoryPlatform, validateDeclaration } from "./memory/platform.js"
import {
  bytes,
  pageSharedMemoryLedger,
  type SharedMemoryDeclaration,
  type RuntimeReservations,
} from "./memory/reservations.js"
import {
  ProgramCollection,
  type ProgramHost,
  type ProgramsOptions,
  type RuntimePrograms,
} from "./programs/collection.js"
import type { RuntimeDisplay } from "./browser/display/owner.js"
export type {
  RuntimeDisplay,
  GraphicsSession,
  DisplayGpuBinding,
  DisplayGraphicsGrant,
  DisplayGpuClient,
  DisplaySinkRebindResult,
  DisplaySurface,
  DisplaySurfaceOptions,
  DisplayGroupSurfaceUpdate,
  DisplayRevisionCommit,
  DisplayPixelFormat,
  DisplayShmError,
  DisplayShmErrorCode,
  DisplayShmFrame,
  DisplayRect,
  DisplayPackedRect,
  ShmBatch,
  ShmChange,
  ShmImage,
  ShmOutput,
  ShmPlacement,
  ShmTarget,
} from "./browser/display/owner.js"
type RuntimeDisplayOwner = ReturnType<
  (typeof import("./browser/display/owner.js"))["createDisplayOwner"]
>

import type { RuntimeAudio } from "./browser/audio/owner.js"
export type {
  AudioContextStateName,
  AudioGrant,
  AudioGrantOptions,
  AudioResumeOptions,
  AudioSession,
  RuntimeAudio,
} from "./browser/audio/owner.js"
import type { RuntimeMedia } from "./browser/media/owner.js"
export type {
  MediaGrant,
  MediaGrantOptions,
  MediaSession,
  RuntimeMedia,
} from "./browser/media/owner.js"

import type { RuntimeNetwork } from "./browser/net/runtime.js"
export type {
  RuntimeNetwork,
  RuntimeNetworkHelper,
  RuntimeNetworkPathScope,
} from "./browser/net/runtime.js"
export {
  RuntimeNetworkLookupError,
  type RuntimeNetworkLookupErrorCode,
  type RuntimeNetworkLookupOptions,
  type RuntimeNetworkLookupResult,
} from "./browser/net/address.js"

import {
  FilesystemStartupStopError,
  isEmbedderKernel,
  SharedFilesystem,
  SharedFilesystemStatus,
  type SharedFilesystemOptions,
} from "./browser/shared-fs.js"
import type {
  FilesystemRuntimeOptions,
  MountManager,
  RuntimeViewGrants,
} from "./vfs/public/types.js"
import type {
  BrokerStrategies,
  BrowserProcessBroker,
  BrowserProcessBrokerOptions,
} from "./browser/process-broker.js"
export type { WorkerMemoryObservation } from "./browser/process-broker.js"
import type { OperationDiagnostics } from "./browser/operations/types.js"
export type {
  OperationDiagnostics,
  OperationImage,
  OperationPhase,
  OperationResult,
  OperationSummary,
} from "./browser/operations/types.js"
export type { ProcessStartState, ProcessStartStep } from "./browser/process-start.js"
export type { MemoryGroupLaunch, RootMemoryGroupMember } from "./browser/process-broker.js"
import type { MemoryGroupPolicyOptions } from "./group/state.js"
export type {
  MemoryGroupHandle,
  MemoryGroupPolicyOptions,
  MemoryGroupSnapshot,
} from "./group/state.js"
import {
  createProcessIdentity,
  snapshotHostIdentity,
  type RuntimeHostIdentity,
  type RuntimeProcessIdentity,
} from "./browser/process-context.js"
export type { RuntimeHostIdentity, RuntimeProcessIdentity } from "./browser/process-context.js"
import { ProcessIdentityAllocator } from "./proc/identity.js"
import type {
  RegisteredExecutable,
  ExecutableRegistry,
  ScriptExecutable,
  AdapterExecution,
} from "./proc/registry.js"
import type { ProcessContext, ProcessHandle } from "./proc/types.js"
import type {
  RuntimeStartupObserver,
  RuntimeStartupStage,
  VfsDescriptor,
  VfsErrorCode,
  VfsIdentity as FilesystemIdentity,
} from "./vfs/runtime-bridge.js"
export type { RuntimeStartupStage, RuntimeStartupObserver, VfsDescriptor, VfsErrorCode }
export { RuntimeFileError, RuntimeFileFailure } from "./core/control/runtime-file-error.js"
export { FileSizeLimitError, getVfsDescriptor, VfsError } from "./vfs/runtime-bridge.js"
export type {
  SharedFilesystemOptions,
  SharedFilesystemState,
  SharedFilesystemStatus,
  SharedFilesystemStateObserver,
  StorageKind,
  RemoveCondition,
  StatOptions,
  PathStat,
  LazyPathSpec,
  LazyPathRegistration,
  LazyPathMaterializer,
} from "./browser/shared-fs.js"
import type { ProcessAdmissionEvent, ProcessAdmissionObserver } from "./proc/admission.js"
import {
  borrowFilesystem,
  borrowHostService,
  borrowProcessService,
  type HostProcessService,
  type ProcessService,
  type RuntimeFilesystem,
} from "./runtime/capabilities.js"
export type {
  HostProcessService,
  ProcessService,
  RuntimeFilesystem,
  RuntimeSupervisor,
} from "./runtime/capabilities.js"
import {
  createAudioSlot,
  createMediaSlot,
  type HardwareOwnerLoaders,
} from "./runtime/audio-media.js"
import { createNetworkSlot } from "./runtime/network.js"
import {
  compileLeasedWasm,
  createProgramDefinitions,
  releaseCompilerBinding,
  snapshotPreparedReceipts,
  type PreparedReceipt,
  type ProgramDefinition,
  type WafflifyBinding,
  type WafflifyPreparer,
} from "./runtime/program-definition.js"
export type {
  PreparedReceipt,
  ProgramDefinition,
  ProgramLoadState,
} from "./runtime/program-definition.js"
export type { ProcessAdmissionEvent, ProcessAdmissionObserver }

/** Adapter-only ownership of a synchronously accepted consumer before lazy process admission. */
export interface RuntimeConsumer {
  readonly filesystem: FilesystemIdentity
  /** Select logical cancellation without physically stopping the consumer. */
  revoke(): void
  /** Physical cleanup; the runtime invokes this only after successful filesystem fences. */
  stop(): void | Promise<void>
}

export type RuntimeProcessContext = ProcessContext & {
  readonly identity: RuntimeProcessIdentity
}
export type GuestLauncher = (
  context: RuntimeProcessContext,
  service: ProcessService,
) => ProcessHandle | Promise<ProcessHandle>
export type HostLauncher = (
  context: RuntimeProcessContext,
  service: HostProcessService,
) => ProcessHandle | Promise<ProcessHandle>
/**
 * Spec §12 `mounts`, `filesystemBudget` and `workspaceOwnership` configure the filesystem
 * directly and take precedence over the same `filesystem` options.
 */
export interface RuntimeOptions extends FilesystemRuntimeOptions {
  /** An issued `declareSharedMemoryPlatform` result. Omission selects the unbounded default. */
  readonly sharedMemory?: SharedMemoryDeclaration
  readonly programs?: ProgramsOptions
  /** Trusted build receipts for executable files. Snapshotted at creation and matched by output SHA-256. */
  readonly preparedReceipts?: readonly PreparedReceipt[]
  /** Explicit runtime host identity. Omission leaves host identity unsupported. */
  hostIdentity?: RuntimeHostIdentity
  filesystem?: Omit<SharedFilesystemOptions, "worker" | "opfsIo">
  readonly workers?: {
    /**
     * The VFS kernel Worker. An embedder's own receives each spawned or exec'd process's
     * filesystem lane and each lane the page connects; those keep their charges until their
     * receipts. A lane never posted to it, such as a command root's or the lane of a successor
     * whose descriptor clone was refused, still returns, as do command roots' process directories
     * and pipe registries. See docs/shared-memory.md.
     */
    readonly fs?: WorkerSource
    /** Returns a fresh OPFS I/O Worker. Required for OPFS when fs is a factory. */
    readonly opfsIo?: () => Worker
    readonly preview1?: WorkerSource
    readonly notification?: WorkerSource
    readonly processOwner?: WorkerSource
    readonly display?: WorkerSource
    readonly media?: WorkerSource
    readonly audioWorklet?: string | URL
  }
  /** Inject a host, not a second runtime. The factory receives this runtime's exact owners. */
  processHost?: (
    options: BrowserProcessBrokerOptions,
  ) => BrowserProcessBroker | Promise<BrowserProcessBroker>
  /** Optional admission metadata; retain a bounded history in the consumer if needed.
   * Observers must not reenter process control. Throws and rejected async returns are ignored. */
  onProcessAdmission?: ProcessAdmissionObserver
  /**
   * Errors of the process service that no call returns, such as a `RuntimeFileError` when the first
   * `fork` cannot download its driver. Without it they go to `console.error`. Throws and rejected
   * async returns are ignored. See docs/runtime-startup.md.
   */
  readonly onError?: (error: unknown) => void
  /** Capture bounded post-entry operation observations for eligible Preview 1 commands. */
  readonly observeOperations?: boolean
  /** Optional filesystem startup milestones, never awaited. See docs/runtime-startup.md. */
  onStartupStage?: RuntimeStartupObserver
  /** Memory group limits: members, parallelism, page budget. See docs/memory-groups.md. */
  memoryGroups?: MemoryGroupPolicyOptions
}
export interface Runtime {
  readonly sharedMemory: Pick<RuntimeReservations, "snapshot" | "check">
  readonly programs: RuntimePrograms
  readonly hostIdentity: RuntimeHostIdentity | null
  readonly filesystem: RuntimeFilesystem
  /** The kernel namespace's mount table (Spec §12). */
  readonly mounts: MountManager
  /** Issue a scoped RuntimeView port for owner-issued grants; see `connectRuntimeView`. */
  createViewPort(grants: RuntimeViewGrants): MessagePort
  /** Shared before process activation so synchronous worker stubs can reserve identities. */
  readonly identities: ProcessIdentityAllocator
  readonly disposed: boolean
  /** Boot a real PID 1 init process with `/dev/console` and guest-owned PTYs. */
  boot(
    executable: string,
    options?: import("./runtime/boot-system.js").BootOptions,
  ): Promise<import("./runtime/boot-system.js").BootedSystem>
  /** Open a host-held PTY master for interactive command sessions. */
  openTerminal(options?: OpenTerminalOptions): RuntimeTerminal
  spawn(executable: string, args?: readonly string[], options?: SpawnCommandOptions): RunningCommand
  run(
    executable: string,
    args?: readonly string[],
    options?: SpawnCommandOptions,
  ): Promise<CommandResult>
  /** Registers cleanup after owned processes stop. The returned function unregisters it. */
  onDispose(cleanup: () => void | Promise<void>): () => void
  /** Register an absolute canonical path; the caller creates its regular file before spawn.
   * Paths registered with the same source loader function share one compiled module.
   * Releasing the lease removes only this registration, never files or running processes. */
  registerProgram(name: string, program: ProgramDefinition): () => void
  /** Releasing the lease removes only this registration, never running processes. */
  registerAdapter(name: string, launch: GuestLauncher): () => void
  /** Capture a host-only launcher. Its image cannot acquire a guest Worker or group. */
  registerHostAdapter(name: string, launch: HostLauncher): () => void
  /** Adapter plumbing, not an application/shell API. Release only after another owner accepts
   * the consumer synchronously, or its physical cleanup is proven complete. */
  retainConsumer(consumer: RuntimeConsumer): () => void
  /** Lazy runtime-owned localhost services, independent of process activation. */
  network(): Promise<RuntimeNetwork>
  /** Lazy display ownership. Does not activate processes or start a GPU service. */
  display(): Promise<RuntimeDisplay>
  /** Lazy Web Audio ownership. Does not activate processes or create an AudioContext until used. */
  audio(): Promise<RuntimeAudio>
  /** Lazy WebCodecs media ownership. Does not activate processes or start a media Worker until used. */
  media(): Promise<RuntimeMedia>
  processes(): Promise<ProcessService>
  /** Pull a scalar snapshot without activating process services. */
  operationDiagnostics(): OperationDiagnostics
  dispose(): Promise<void>
}

type PhysicalStop = () => void | Promise<void>

function joinStop({
  owner,
  stop,
  physicalStops,
  cleanupDebt,
}: {
  owner: object
  stop: PhysicalStop
  physicalStops: Map<object, PhysicalStop>
  cleanupDebt: Map<object, Promise<void>>
}): Promise<void> {
  let joined: Promise<void>
  try {
    joined = Promise.resolve(stop())
  } catch (error) {
    joined = Promise.reject(error)
  }
  cleanupDebt.set(owner, joined)
  void joined.then(
    () => {
      cleanupDebt.delete(owner)
      physicalStops.delete(owner)
    },
    () => {},
  )
  return joined
}

function stopFailures(results: readonly PromiseSettledResult<void>[]): unknown[] {
  return results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []))
}

/** The page is the sole owner. Duplicate bundles share only the guard, not a service locator. */
export function createRuntime(options: RuntimeOptions = {}): Runtime {
  return constructRuntime(options)
}

/** Internal test seam for the owners' dynamic imports. */
export interface RuntimeOwnerLoaders extends HardwareOwnerLoaders {
  readonly loadDisplay?: () => Promise<typeof import("./browser/display/owner.js")>
}

/** Internal test entry only. Replaces broker strategies without marking processes handed out. */
export function createRuntimeWith(
  options: RuntimeOptions = {},
  brokerStrategies?: BrokerStrategies,
  hardwareLoaders?: RuntimeOwnerLoaders,
  prepare?: WafflifyPreparer["prepare"],
): Runtime {
  return constructRuntime(options, prepare, brokerStrategies, hardwareLoaders)
}

const compilerBindings = new WeakMap<Runtime, WafflifyBinding>()

/** Internal seam for testing runtime-owned compiler cache lifecycle without public surface. */
export function runtimeCompilerBinding(runtime: Runtime): WafflifyBinding | undefined {
  return compilerBindings.get(runtime)
}

function constructRuntime(
  options: RuntimeOptions,
  prepare?: WafflifyPreparer["prepare"],
  brokerStrategies?: BrokerStrategies,
  hardwareLoaders?: RuntimeOwnerLoaders,
): Runtime {
  const observeOperations = options.observeOperations === true
  // Read once: the hand-out latch and the hand-out itself must see the same embedder code.
  const { processHost, workers } = options
  // Resolve startup inputs before claiming the page. An embedder's getter can throw.
  const preview1Worker = workers?.preview1
  const processOwnerWorker = workers?.processOwner
  const filesystemWorker = workers?.fs
  const opfsIo = workers?.opfsIo
  const audioWorklet = workers?.audioWorklet
  const mediaWorker = workers?.media
  const loadAudio = hardwareLoaders?.loadAudio
  const loadMedia = hardwareLoaders?.loadMedia
  const loadDisplay = hardwareLoaders?.loadDisplay ?? (() => import("./browser/display/owner.js"))
  const owner = new PageRuntimeOwner()
  let receipts: ReturnType<typeof snapshotPreparedReceipts>
  let hostIdentity: ReturnType<typeof snapshotHostIdentity>
  let reservations: RuntimeReservations
  let bounded = false
  let restoreControlAllocator: () => void
  try {
    receipts = snapshotPreparedReceipts(options.preparedReceipts)
    hostIdentity = snapshotHostIdentity(options?.hostIdentity)
    const declared: unknown = options.sharedMemory
    // Only omission selects the default; null, foreign and recovered defaults are refused.
    const platform =
      declared === undefined ? defaultSharedMemoryPlatform : validateDeclaration(declared)
    bounded = platform.kind === "bounded"
    reservations = pageSharedMemoryLedger(platform).openRuntime(platform)
    restoreControlAllocator = installSharedControlAllocator((length) =>
      reservations.buffer("control", { kind: "fixed-buffer", length: bytes(length) }),
    )
  } catch (error) {
    owner.release()
    throw error
  }
  const releaseConstruction = () => {
    reservations.dispose()
    restoreControlAllocator()
    owner.release()
  }
  let startupStop: Promise<void> | FilesystemStartupStopError | undefined
  let filesystem: SharedFilesystem
  let identities: ProcessIdentityAllocator
  let registry: ExecutableRegistry | undefined
  let host: BrowserProcessBroker | undefined
  try {
    if (typeof SharedArrayBuffer !== "function")
      throw new Error("Page runtime requires SharedArrayBuffer and cross-origin isolation")
    identities = new ProcessIdentityAllocator()
    const settings: SharedFilesystemOptions = {
      ...options.filesystem,
      ...(options.mounts ? { mounts: options.mounts } : {}),
      ...(options.filesystemBudget ? { filesystemBudget: options.filesystemBudget } : {}),
      ...(options.workspaceOwnership ? { workspaceOwnership: options.workspaceOwnership } : {}),
      ...(options.timezone !== undefined ? { timezone: options.timezone } : {}),
      worker: filesystemWorker,
      opfsIo,
    }
    filesystem = new SharedFilesystem(
      settings,
      options.onStartupStage,
      reservations,
      isEmbedderKernel(filesystemWorker),
      undefined,
      (result) => {
        startupStop = result
      },
      () => host?.reclaimMainSpare?.() ?? Promise.resolve(false),
    )
  } catch (error) {
    // No instance escaped. The stop already requested by the constructor owns the proof.
    if (startupStop instanceof FilesystemStartupStopError) owner.unavailable(startupStop)
    else if (startupStop) void startupStop.then(releaseConstruction, () => owner.unavailable(error))
    else releaseConstruction()
    throw error
  }
  const releaseOnceRetired = (failure: unknown) => {
    const settled = () => {
      if (filesystem.stopped) releaseConstruction()
      else owner.unavailable(failure)
    }
    void filesystem.retire().then(settled, settled)
  }
  const compiler: WafflifyBinding | undefined =
    prepare || bounded
      ? {
          ...(prepare
            ? { wafflify: { reservations: { admit: reservations.admit }, prepare } }
            : {}),
          bounded,
        }
      : undefined
  const releaseCompiler = () => releaseCompilerBinding(compiler)
  /**
   * A construction failed after the filesystem started: stop its Workers and free this page, as a
   * failed startup does. Workers that cannot be stopped keep the charges and the page guard until
   * the filesystem's own disposal proves them stopped, whatever else that disposal reports.
   */
  const abandonConstruction = (failure: unknown): never => {
    releaseCompiler()
    try {
      filesystem.abandon(failure)
    } catch (kept) {
      releaseOnceRetired(kept)
      throw kept
    }
    // A requested stop is not a proven one: an unproven kernel exit keeps the page until its proof.
    if (filesystem.stopped) releaseConstruction()
    else releaseOnceRetired(failure)
    throw failure
  }
  /** A construction step after the filesystem started; see `abandonConstruction`. */
  const constructing = <T>(step: () => T): T => {
    try {
      return step()
    } catch (error) {
      return abandonConstruction(error)
    }
  }
  const adapters = new Map<string, AdapterExecution>()
  const bindings = new ExecutableBindingStore<RegisteredExecutable | ScriptExecutable>({
    statFileIdentity: (path) => filesystem.statFileIdentity(path),
    inFlightHostWrite: (path) => filesystem.inFlightHostWrite(path),
    setHostWriteObserver: (observer) => filesystem.setHostWriteObserver(observer),
  })
  const getRegistry = memoizeLoad((): Promise<ExecutableRegistry> =>
    import("./proc/registry.js").then(({ createExecutableLeaseHandle, ExecutableRegistry }) => {
      const rawWasmLaunch = programLauncher(runtime)
      const rawWasmExecution: AdapterExecution = Object.freeze({
        kind: "guest",
        preview1: true,
        launch: (context: ProcessContext) =>
          ownLaunch(() =>
            rawWasmLaunch(
              { ...context, identity: createProcessIdentity(context, hostIdentity) },
              service!,
            ),
          ),
      })
      registry = new ExecutableRegistry({
        bindings,
        rawWasmAdapter: "waffle-preview1",
        rawWasmExecution,
        acquireLease: async (path, cwdContext, signal) => {
          const acquired = await filesystem.acquireExecutableLease(path, cwdContext, signal)
          if (!acquired) return undefined
          return createExecutableLeaseHandle(
            acquired,
            (id, maxBytes) => filesystem.readExecutableLease(id, maxBytes),
            (id) => filesystem.releaseExecutableLease(id),
          )
        },
        probe: (path, cwdContext, signal) => filesystem.probeExecutable(path, cwdContext, signal),
        compileRawWasm: (lease) => compileLeasedWasm(lease, assertLive, compiler, receipts),
      })
      return registry
    }),
  )
  const launching = new Set<Promise<ProcessHandle>>()
  const physicalStops = new Map<object, PhysicalStop>()
  const cleanupDebt = new Map<object, Promise<void>>()
  const consumers = new Set<RuntimeConsumer>()
  const disposalHooks = new Set<() => void | Promise<void>>()
  let disposed = false
  let ownedActivation: Promise<BrowserProcessBroker> | undefined
  let activation: Promise<ProcessService> | undefined
  let publicProcessesActivation: Promise<ProcessService> | undefined
  let displayOwner: RuntimeDisplayOwner | undefined
  let ownedDisplay: Promise<RuntimeDisplayOwner | undefined> | undefined
  let displayActivation: Promise<RuntimeDisplay> | undefined
  let displayHandedOut = false
  let disposal: Promise<void> | undefined
  let disposalPreparation: Promise<() => Promise<void>> | undefined
  let terminationFence: Promise<void> | undefined
  let service: ProcessService | undefined
  /**
   * Latched before the process service, or a command root's buffers, reach embedder code:
   * through `processes()`, an injected host, an embedder Preview 1 or process-owner Worker, a
   * host adapter, or a guest adapter other than `installPrograms`' own Preview 1 launch.
   * `runtime.run` borrows the process owner through `commandOwners` and never latches.
   */
  let processesHandedOut =
    processHost !== undefined || preview1Worker !== undefined || processOwnerWorker !== undefined
  // Embedder code can reach every process's lanes too: none is refunded before its receipt. An
  // embedder filesystem Worker keeps only the lanes posted to it; the filesystem tracks those.
  if (processesHandedOut) {
    filesystem.handOutLanes()
    reservations.programBuffers.exposeAll()
  }
  /** One-way: from here every live and later command root's buffers and lanes stay charged. */
  const handOutProcesses = () => {
    if (processesHandedOut) return
    processesHandedOut = true
    filesystem.handOutLanes()
    reservations.programBuffers.exposeAll()
    host?.exposeCommandRoots?.()
    host?.disableMainSpare?.()
  }
  let commandOwner: CommandOwner | undefined
  let hostService: HostProcessService | undefined
  let booted = false
  let libraryActive = false
  const assertNotBooted = () => {
    if (booted) throw new Error("Cannot use library command APIs on a booted runtime")
  }
  const assertLive = () => {
    if (disposed) throw new Error("Runtime is disposed")
  }
  const liveCall = <T>(operation: () => Promise<T>): Promise<T> => {
    if (disposed) return Promise.reject(new Error("Runtime is disposed"))
    return operation()
  }
  const networkSlot = createNetworkSlot({
    filesystem,
    reservations,
    isDisposed: () => disposed,
    assertLive,
  })
  const audioSlot = createAudioSlot({
    reservations,
    workletUrl: audioWorklet,
    isDisposed: () => disposed,
    assertLive,
    attachOwned: (pending) => {
      owner.audio = pending
    },
    loadOwner: loadAudio,
  })
  const mediaSlot = createMediaSlot({
    reservations,
    bounded,
    worker: mediaWorker,
    isDisposed: () => disposed,
    assertLive,
    attachOwned: (pending) => {
      owner.media = pending
    },
    loadOwner: loadMedia,
  })
  const buildProgramDefinition = createProgramDefinitions({
    compiler,
    assertLive,
    adapters,
    hasPath: (path) => bindings.hasPath(path),
  })
  const ownLaunch = (
    launch: () => ProcessHandle | Promise<ProcessHandle>,
  ): Promise<ProcessHandle> => {
    let launched: ProcessHandle | Promise<ProcessHandle>
    try {
      launched = launch()
    } catch (error) {
      launched = Promise.reject(error)
    }
    const pending = Promise.resolve(launched).then((handle) => {
      if (!handle || typeof handle.terminate !== "function")
        throw new TypeError("Launcher must return a process handle")
      let stopping: Promise<void> | undefined
      const owned: ProcessHandle = {
        terminate() {
          stopping ??= Promise.resolve().then(async () => {
            if (terminationFence) await terminationFence
            await handle.terminate()
            physicalStops.delete(owned)
          })
          return stopping
        },
      }
      physicalStops.set(owned, owned.terminate)
      return owned
    })
    launching.add(pending)
    void pending.then(
      () => launching.delete(pending),
      () => launching.delete(pending),
    )
    return pending
  }
  const borrowedFilesystem = constructing(() => borrowFilesystem(filesystem, assertLive))
  const registerAdapter = (
    name: string,
    kind: AdapterExecution["kind"],
    launch: GuestLauncher,
  ): (() => void) => {
    assertLive()
    if (!name || typeof launch !== "function")
      throw new TypeError("Adapter name and launcher are required")
    if (adapters.has(name)) throw new Error(`Adapter already registered: ${name}`)
    const trusted = trustedLaunchers.has(launch)
    const invoke = (context: ProcessContext) =>
      launch({ ...context, identity: createProcessIdentity(context, hostIdentity) }, service!)
    const execution: AdapterExecution = Object.freeze({
      kind,
      ...(trusted ? { preview1: true as const } : {}),
      launch: trusted
        ? (context: ProcessContext) => ownLaunch(() => invoke(context))
        : (context: ProcessContext) =>
            ownLaunch(() => {
              host?.disableMainSpare?.()
              if (!host?.hasUnstoppedMainSpare?.()) return invoke(context)
              return host
                .settleMainSpare()
                .then(() => {
                  assertLive()
                })
                .catch((error: unknown) => {
                  host?.markNeverConstructed?.(error, context.pid)
                  throw error
                })
                .then(() => invoke(context))
            }),
    })
    adapters.set(name, execution)
    let registered = true
    return () => {
      if (!registered) return
      registered = false
      if (!disposed && adapters.get(name) === execution) adapters.delete(name)
    }
  }
  const suspend = (failures: unknown[]) => {
    if (!host) return
    try {
      host.suspend()
    } catch (error) {
      failures.push(error)
    }
  }
  const finishDisposal = (prepared: Promise<() => Promise<void>>, retry: boolean) => {
    const { promise, resolve, reject } = Promise.withResolvers<void>()
    disposal = owner.disposal = promise
    void prepared
      .then(
        (finish) => finish(),
        (error: unknown) => {
          if (retry) host?.suspend()
          throw error
        },
      )
      .then(
        () => {
          disposalPreparation = undefined
          resolve()
        },
        (error: unknown) => {
          // The full attempt settled. A possible future retry is not pending work.
          owner.unavailable(error)
          if (host?.ownerStopFailure || filesystem.kernelStopFailure) disposal = undefined
          else disposalPreparation = undefined
          reject(error)
        },
      )
    return promise
  }
  const preloadProcessModules = (): void => {
    void import("./proc/registry.js").catch(() => {})
    void import("./proc/table.js").catch(() => {})
    if (!processHost) void import("./browser/process-broker.js").catch(() => {})
    void import("./proc/supervisor.js").catch(() => {})
  }
  const activateProcesses = (): Promise<ProcessService> => {
    if (disposed) return Promise.reject(new Error("Runtime is disposed"))
    if (activation) return activation
    const pendingHost = Promise.resolve().then(async (): Promise<BrowserProcessBroker> => {
      const startup = programCollection.awaitStartupSettled().then(() => {
        programCollection.assertCoherent()
      })
      const brokerModulePromise = processHost ? undefined : import("./browser/process-broker.js")
      const [, activeRegistry, { ProcessTable }, brokerModule] = await Promise.all([
        startup,
        getRegistry(),
        import("./proc/table.js"),
        brokerModulePromise,
      ])
      const table = new ProcessTable(identities)
      const hostOptions: BrowserProcessBrokerOptions = {
        reservations,
        processesPrivate: () => !processesHandedOut,
        canSpeculateMain: () => !processesHandedOut && !displayHandedOut,
        hostIdentity,
        bootEpochNs: filesystem.bootEpochNs,
        filesystem: {
          connect: (identity, park) => filesystem.connect(identity, park),
          connectSibling: (identity, park, creator) =>
            filesystem.connectSibling(identity, park, creator),
          revokeLane: (identity) => filesystem.revokeLane(identity),
          retirePredecessor: (identity, successor, cancelled) =>
            filesystem.retirePredecessor(identity, successor, cancelled),
          endLane: (lane) => filesystem.endLane(lane),
          revoke: (identity) => filesystem.revoke(identity),
          reap: (identity) => filesystem.reapProcess(identity),
          quiesce: (identity) => filesystem.quiesce(identity),
          [retainOwnerSlots]: (context) => filesystem[retainOwnerSlots](context),
          releaseLanes: (identity, unmapped) => filesystem.releaseLanes(identity, unmapped),
          reserveSuccessor: (...args) => filesystem.reserveSuccessor(...args),
          publishImage: (identity, argv, exePath) =>
            filesystem.publishImage(identity, argv, exePath),
          initProcessCwd: (identity, cwd, image, task) =>
            filesystem.initProcessCwd(identity, cwd, image, task),
          setTtyTable: (contextKey, buffer) => filesystem.setTtyTable(contextKey, buffer),
          setProcessDirectory: (root, directory) => filesystem.setProcessDirectory(root, directory),
          attachSpawned: (template, child, park) => filesystem.attachSpawned(template, child, park),
          exitSpawned: (contextKey, retiresChildContextKey) =>
            filesystem.exitSpawned(contextKey, retiresChildContextKey),
          exposeProcess: (contextKey) => filesystem.exposeProcess(contextKey),
          openSpawnLane: (stopped) => filesystem.openSpawnLane(stopped),
          fenceSpawnLane: (laneId) => filesystem.fenceSpawnLane(laneId),
          releaseSpawnLane: (laneId) => filesystem.releaseSpawnLane(laneId),
          onWatchWake: (listener) => filesystem.onWatchWake(listener),
          setSignalfdMaskHandler: (handler) => filesystem.setSignalfdMaskHandler(handler),
          notifyEpollSignal: (root, pid, signal) => filesystem.notifyEpollSignal(root, pid, signal),
          notifyEpollTty: (root, slot) => filesystem.notifyEpollTty(root, slot),
          onOwnerLost: (listener) => filesystem.onOwnerLost(listener),
          contextForLane: (laneId) => filesystem.contextForLane(laneId),
          registerSharedGuestMemory: (contextKey, memory, backing, copyControl) =>
            filesystem.producerMemories.register(contextKey, memory, backing, copyControl),
          detachProducerMemory: (contextKey) => filesystem.producerMemories.detach(contextKey),
          serveKernelEndpoints: (server) => filesystem.serveKernelEndpoints(server),
        },
        identities,
        registry: activeRegistry,
        table,
        onError: options.onError,
        onProcessAdmission: options.onProcessAdmission,
        observeOperations,
        notificationWorker: options.workers?.notification,
        preview1Worker: () => serviceWorkerSource(RuntimeService.Preview1, preview1Worker),
        processOwnerWorker,
        memoryGroups: options.memoryGroups,
        assertProgramsCoherent: () => programCollection.assertCoherent(),
        activateSocketRouter: async () => {
          if (disposed) return undefined
          await runtime.network()
          return networkSlot.current?.ensureSocketRouter()
        },
        currentSocketRouter: () => networkSlot.current?.currentSocketRouter(),
        launchCommand: (context, capabilities) =>
          ownLaunch(async () => {
            const { runCommand } = await import("./proc/command-runner.js")
            assertLive()
            return runCommand(context, capabilities)
          }),
        launch: (context) => {
          assertLive()
          if (!context.execution) throw new Error(`Unbound adapter: ${context.adapter}`)
          return context.execution.launch(context)
        },
      }
      const createHost = () => {
        if (processHost) return processHost(hostOptions)
        return brokerStrategies
          ? brokerModule!.createBrokerWith(hostOptions, brokerStrategies)
          : new brokerModule!.BrowserProcessBroker(hostOptions)
      }
      const created = await createHost()
      host = created
      if (observeOperations && !disposed) {
        await prepareOperationDiagnostics(
          created,
          () => disposed,
          () => {
            if (host === created) host = undefined
          },
        )
      }
      return created
    })
    ownedActivation = pendingHost
    const pendingActivation = pendingHost.then(
      (owner) => {
        assertLive()
        // Every caller but the runtime's own Preview 1 launcher holds a handed-out service, and the
        // hand-out latch already keeps every lane its transports and launches carry charged.
        service = borrowProcessService(owner, assertLive)
        commandOwner = {
          broker: owner,
          identity: () => filesystem.createPrivateIdentity(),
        }
        return service
      },
      (error: unknown) => {
        if (!host && !disposed && activation === pendingActivation) {
          activation = undefined
        }
        throw error
      },
    )
    activation = pendingActivation
    return activation
  }
  const runtime: Runtime = {
    sharedMemory: Object.freeze({
      snapshot: () => reservations.snapshot(),
      check: (plan) => reservations.check(plan),
    }),
    hostIdentity,
    get programs() {
      return programCollection.view
    },
    filesystem: borrowedFilesystem,
    mounts: Object.freeze<MountManager>({
      list: () => filesystem.mounts.list(),
      mount: (spec) => liveCall(() => filesystem.mounts.mount(spec)),
      bind: (source, at, bindOptions) =>
        liveCall(() => filesystem.mounts.bind(source, at, bindOptions)),
      unmount: (id, unmountOptions) =>
        liveCall(() => filesystem.mounts.unmount(id, unmountOptions)),
    }),
    createViewPort(grants) {
      assertLive()
      return filesystem.createViewPort(grants)
    },
    identities,
    get disposed() {
      return disposed
    },
    boot(executable, bootOptions) {
      if (disposed) return Promise.reject(new Error("Runtime is disposed"))
      if (booted) return Promise.reject(new Error("Runtime is already booted"))
      if (libraryActive) {
        return Promise.reject(new Error("Cannot boot a runtime that already ran library commands"))
      }
      booted = true
      preloadProcessModules()
      return import("./runtime/boot-system.js")
        .then(({ bootRuntimeSystem }) => bootRuntimeSystem(runtime, executable, bootOptions))
        .catch((error) => {
          booted = false
          throw error
        })
    },
    openTerminal(options = {}) {
      assertLive()
      assertNotBooted()
      libraryActive = true
      if (options === null || typeof options !== "object")
        throw new TypeError("Terminal options must be an object")
      const cols = validateTerminalDimension(options.cols ?? 80, "cols")
      const rows = validateTerminalDimension(options.rows ?? 24, "rows")
      return createRuntimeTerminalShell({
        runtime,
        disposeSignal: commandDisposalSignal(runtime),
        cols,
        rows,
        loadBackend: (initialCols, initialRows, isClosed) => {
          preloadProcessModules()
          return import("./browser/host-terminal.js").then(({ createHostTerminalBackend }) =>
            createHostTerminalBackend(runtime, initialCols, initialRows, isClosed),
          )
        },
      })
    },
    spawn(executable, args, options) {
      assertLive()
      assertNotBooted()
      libraryActive = true
      programCollection.assertCoherent()
      const started = performance.now()
      const input = snapshotCommand(executable, { ...options, args, filesystem: "runtime-root" })
      if (isRuntimeTerminal(input.terminal)) {
        const handle = lookupRuntimeTerminal(input.terminal)
        if (!handle || handle.runtime !== runtime)
          throw new TypeError("Terminal belongs to another runtime")
        if (handle.isClosed()) throw new Error("Terminal is closed")
      }
      preloadProcessModules()
      const runCommandModule = import("./browser/run-command.js")
      void runCommandModule.catch(() => {})
      let active: RunningCommand | undefined
      let killedAt: number | undefined
      const pending = import("./proc/start-command.js").then(
        ({ startPreparedCommand }) =>
          (active = startPreparedCommand(
            runtime,
            executable,
            input,
            started,
            killedAt,
            runCommandModule,
          )),
      )
      const result = pending.then((command) => command.result)
      // Marked handled, as a stream's `closed` promise is: a caller that never reads the result gets
      // no unhandled rejection when the runtime is disposed under the command, and one that awaits
      // it still sees the rejection.
      void result.catch(() => {})
      function kill() {
        if (active) void active.signal(9)
        else killedAt ??= performance.now()
        return result
      }
      return {
        result,
        kill,
        async signal(signal) {
          if (signal === 9) {
            // The result is already marked handled; a signal settles on delivery, not on exit.
            void kill()
            return
          }
          await (await pending).signal(signal)
        },
      }
    },
    async run(executable, args, options) {
      return runtime.spawn(executable, args, options).result
    },
    onDispose(cleanup) {
      assertLive()
      if (typeof cleanup !== "function") throw new TypeError("Runtime cleanup must be a function")
      const hook = () => cleanup()
      disposalHooks.add(hook)
      return () => {
        disposalHooks.delete(hook)
      }
    },
    operationDiagnostics() {
      assertLive()
      if (!observeOperations) return { status: "disabled" }
      return host?.operationDiagnostics() ?? { status: "empty" }
    },
    registerAdapter(name, launch) {
      // Only `installPrograms`' own Preview 1 launcher keeps the service inside the runtime.
      const trusted = trustedLaunchers.has(launch)
      if (!trusted) handOutProcesses()
      return registerAdapter(name, "guest", launch)
    },
    registerHostAdapter(name, launch) {
      assertLive()
      handOutProcesses()
      if (typeof launch !== "function") throw new TypeError("Host launcher is required")
      return registerAdapter(name, "host", (context) => {
        hostService ??= borrowHostService(service!, assertLive)
        return launch(context, hostService)
      })
    },
    registerProgram(name, program) {
      const executable = buildProgramDefinition(name, program)
      const releaseDirect = bindings.registerDirect(name, executable)
      let registered = true
      return () => {
        if (!registered) return
        registered = false
        if (disposed) return
        releaseDirect()
      }
    },
    retainConsumer(consumer) {
      assertLive()
      // Capture authority and callbacks before admission. Accessors can reenter disposal;
      // the final liveness check prevents inserting behind its synchronous ownership snapshot.
      const identity = consumer.filesystem
      const filesystem = { ...identity, revocations: identity.revocations.slice() }
      const revoke = consumer.revoke.bind(consumer),
        stop = consumer.stop.bind(consumer)
      assertLive()
      const owned: RuntimeConsumer = { filesystem, revoke, stop }
      consumers.add(owned)
      physicalStops.set(owned, stop)
      return () => {
        // Disposal now owns this fence and stop, including releases from cancellation hooks.
        if (disposed) return
        consumers.delete(owned)
        physicalStops.delete(owned)
      }
    },
    display() {
      if (disposed) return Promise.reject(new Error("Runtime is disposed"))
      if (!displayHandedOut) {
        displayHandedOut = true
        host?.disableMainSpare?.()
      }
      ownedDisplay ??= loadDisplay().then(
        ({ createDisplayOwner }) => {
          if (disposed) return undefined
          displayOwner = createDisplayOwner(assertLive, { worker: options.workers?.display })
          return displayOwner
        },
        (error: unknown) => {
          ownedDisplay = undefined
          throw error
        },
      )
      owner.display = ownedDisplay
      if (!displayActivation) {
        const pending = Promise.all([
          ownedDisplay,
          Promise.resolve().then(async () => {
            host?.disableMainSpare?.()
            await host?.settleMainSpare?.()
          }),
        ]).then(([createdDisplay]) => {
          assertLive()
          if (!createdDisplay) throw new Error("Runtime is disposed")
          return createdDisplay.display
        })
        const guarded = pending.catch((error: unknown) => {
          if (!disposed && displayActivation === guarded) displayActivation = undefined
          throw error
        })
        displayActivation = guarded
      }
      return displayActivation
    },
    audio() {
      return audioSlot.activate()
    },
    media() {
      return mediaSlot.activate()
    },
    network() {
      return networkSlot.activate()
    },
    processes() {
      if (disposed) return Promise.reject(new Error("Runtime is disposed"))
      // The service, and every record it reaches, leaves the runtime here.
      handOutProcesses()
      if (publicProcessesActivation) return publicProcessesActivation
      const pending = activateProcesses().then(async (activated) => {
        host?.disableMainSpare?.()
        await host?.settleMainSpare?.()
        assertLive()
        return activated
      })
      const guarded = pending.catch((error: unknown) => {
        if (!disposed && publicProcessesActivation === guarded) {
          publicProcessesActivation = undefined
        }
        throw error
      })
      publicProcessesActivation = guarded
      return guarded
    },
    dispose() {
      // A caller stops waiting once the kernel's exit is overdue; disposal itself goes on.
      if (disposal) return filesystem.boundedByKernelExit(disposal)
      if (disposalPreparation)
        return filesystem.boundedByKernelExit(finishDisposal(disposalPreparation, true))
      disposed = true
      releaseCompiler()
      filesystem.cancelUnsentStartup()
      // Every wait on the kernel from here on, requests already in flight included, is timed.
      filesystem.beginShutdown()
      networkSlot.current?.fence()
      const watchRetirement = filesystem.stopWatches()
      const programRemoval = programCollection.close()
      void programRemoval.catch(() => {})
      let releaseTermination!: () => void
      terminationFence = new Promise<void>((resolve) => {
        releaseTermination = resolve
      })
      const failures: unknown[] = []
      const throwFailures = (errors = failures) => {
        if (errors.length === 1) throw errors[0]
        if (errors.length > 1) {
          throw new AggregateError(errors, "Runtime disposal failed")
        }
      }
      const pendingStartup =
        filesystem.vfs.persistent &&
        (filesystem.state.status === SharedFilesystemStatus.Opening ||
          filesystem.state.status === SharedFilesystemStatus.Waiting)
      disposalPreparation = Promise.resolve().then(async () => {
        const attempt = async (operation: () => unknown, errors = failures) => {
          try {
            await operation()
          } catch (error) {
            errors.push(error)
          }
        }
        // Initialization is owned too. A factory already in flight cannot escape teardown.
        if (ownedActivation) {
          const suspendedHost = host
          await attempt(async () => {
            host = await ownedActivation
          })
          if (host !== suspendedHost) suspend(failures)
        }
        // A controller may be awaiting an adapter's launch handle when suspension wins.
        // Its late handle and asynchronous stop still belong to this page, not the next owner.
        while (launching.size) await Promise.allSettled(Array.from(launching))
        await attempt(() => watchRetirement)
        if (!pendingStartup && !filesystem.ownershipLost) {
          filesystem.beginRuntimeDispose()
          await attempt(() => filesystem.drainForDisposal())
        }
        // Keep the backend and relays alive while every admitted filesystem request fences.
        const failuresBeforeFences = failures.length
        await Promise.all(
          [
            attempt(() => host?.quiesce()),
            attempt(() => filesystem.quiesce(filesystem.rootIdentity)),
          ].concat(
            Array.from(consumers, (consumer) =>
              attempt(() => filesystem.quiesce(consumer.filesystem)),
            ),
          ),
        )
        // Rejection is not a proof of quiescence. Retain consumers, filesystem and the page
        // guard until this page is destroyed rather than allowing a new owner to overlap them.
        if (failures.length !== failuresBeforeFences) {
          suspend(failures)
          throwFailures()
        }
        const stops = Array.from(physicalStops)
        const hostOwner = host
        const hostStop = hostOwner?.dispose.bind(hostOwner)
        releaseTermination()
        const stopped = await Promise.allSettled(
          stops.map(([owner, stop]) => joinStop({ owner, stop, physicalStops, cleanupDebt })),
        )
        failures.push(...stopFailures(stopped))
        const beforeServices = failures.length
        if (ownedDisplay) {
          const pendingDisplay = ownedDisplay
          await attempt(async () => (await pendingDisplay)?.dispose())
        }
        if (displayOwner?.retained() && failures.length === beforeServices)
          failures.push(new Error("Display retirement is retained"))
        await audioSlot.retire(attempt, failures)
        await mediaSlot.retire(attempt, failures)
        if (failures.length !== beforeServices) throwFailures()
        // Unsettled socket cleanup needs the filesystem: retain it like a failed physical stop.
        const networkRetirement = networkSlot.retire(attempt)
        const networkFailed = networkRetirement ? await networkRetirement : false
        let finalized = false
        return async () => {
          const stopErrors: unknown[] = []
          if (hostOwner && hostStop)
            await attempt(
              () => joinStop({ owner: hostOwner, stop: hostStop, physicalStops, cleanupDebt }),
              stopErrors,
            )
          if (networkFailed || cleanupDebt.size) throwFailures(failures.concat(stopErrors))
          if (!finalized) {
            finalized = true
            await attempt(() => programRemoval)
            const hooks = Array.from(disposalHooks)
            disposalHooks.clear()
            await Promise.all(hooks.map((hook) => attempt(hook)))
            consumers.clear()
          }
          await attempt(() => filesystem.retire(), stopErrors)
          const unendedGroups = hostOwner?.unendedMemoryGroups?.() ?? 0
          if (unendedGroups)
            stopErrors.push(
              new Error(
                `${unendedGroups} memory groups remain unended after filesystem retirement`,
              ),
            )
          // Workers that did not stop may still map their lanes: keep the charges and this page's
          // guard, so no successor starts over them. A failure after they stopped, such as the
          // final sync, is still reported below.
          if (!filesystem.stopped || unendedGroups) throwFailures(failures.concat(stopErrors))
          reservations.dispose()
          restoreControlAllocator()
          adapters.clear()
          bindings.clear()
          owner.release()
          throwFailures(failures.concat(stopErrors))
        }
      })
      const pendingDisposal = finishDisposal(disposalPreparation, false)
      // Publish owned process outcomes before consumer callbacks or display revocation can wake
      // guests. Physical stops still wait for terminationFence and the existing quiescence gates.
      suspend(failures)
      commandDisposals.get(runtime)?.abort()
      // Wake page operations before activation/drain can await startup. Keep the worker
      // and any acquired ownership alive until admitted consumer sections have fenced;
      // the normal final filesystem.dispose() then performs the startup abort handshake.
      if (pendingStartup) {
        try {
          filesystem.revoke(filesystem.rootIdentity)
        } catch (error) {
          failures.push(error)
        }
      }
      // Suspension itself remains synchronous so no new work can race teardown admission.
      for (const consumer of consumers) {
        try {
          filesystem.revoke(consumer.filesystem)
        } catch (error) {
          failures.push(error)
        }
        try {
          consumer.revoke()
        } catch (error) {
          failures.push(error)
        }
      }
      try {
        displayOwner?.suspend()
      } catch (error) {
        failures.push(error)
      }
      audioSlot.suspend(failures)
      mediaSlot.suspend(failures)
      return filesystem.boundedByKernelExit(pendingDisposal)
    },
  }
  if (preview1Worker !== undefined) preview1Workers.set(runtime, preview1Worker)
  // Register private installer filesystem hooks before `ProgramCollection` runs startup installs.
  programFsOwners.set(runtime, {
    writeFileExclusive: (path, data, opts) =>
      filesystem.writeFileExclusiveReceipt(path, data, opts.mode),
    matchFileContent: (path, expected, opts) => filesystem.matchFileContent(path, expected, opts),
    replaceFileIfMatches: async (path, data, opts) => {
      const replaced = await filesystem.replaceFileIfMatches(path, data, opts)
      return replaced
        ? { fileIdentity: replaced.file, contentVersion: replaced.contentVersion }
        : undefined
    },
    removeFileIfMatches: (path, opts) => filesystem.removeFileIfMatches(path, opts),
    reserveProgramBinding: (path, program, ownerGroupId) => {
      const executable = buildProgramDefinition(path, program)
      return bindings.reservePath(path, executable, ownerGroupId)
    },
    beginScriptRebind: (fileIdentity) => bindings.beginFileRebind(fileIdentity),
    rebindScriptGroup: (ownerGroupId, oldRevision, nextRevision) =>
      bindings.rebindGroupRevision(ownerGroupId, oldRevision, nextRevision),
  })
  const programHost: ProgramHost = {
    path: () => bindings.pathDirectories(),
    load: async (path) => {
      assertLive()
      return (await getRegistry()).prepare(path, "/", assertLive)
    },
    // Launches the interpreter registration that script admission checked, never a new lookup.
    launchInterpreter: async (interpreter, context, _service) => {
      const selected = context.interpreter
      if (!selected)
        throw new Error(`Interpreter was not admitted with this script: ${interpreter}`)
      const { adapter, execution } = selected
      if (!execution) throw new Error(`Unbound interpreter adapter: ${adapter}`)
      // A nested script's own dispatch takes the next admitted interpreter, if any.
      return execution.launch({
        ...context,
        adapter,
        execution,
        interpreter: selected.interpreter,
      })
    },
  }
  runtimeInterpreterLaunchers.add(programHost.launchInterpreter)
  // The embedder's program options are read here, and their getters may throw.
  const programCollection = constructing(() => {
    const collection = new ProgramCollection(runtime, programHost, options.programs)
    collection.initialize()
    return collection
  })
  // `runtime.run` reaches the process owner here, never through `processes()`.
  commandOwners.set(runtime, async () => {
    await activateProcesses()
    return commandOwner!
  })
  if (compiler) compilerBindings.set(runtime, compiler)
  return Object.freeze(runtime)
}

async function prepareOperationDiagnostics(
  created: BrowserProcessBroker,
  isDisposed: () => boolean,
  clearHost: () => void,
): Promise<void> {
  try {
    await created.prepareOperationDiagnostics()
  } catch (error) {
    if (isDisposed()) throw error
    await disposeFailedBroker(created, error)
    if (!isDisposed()) clearHost()
    throw error
  }
}

async function disposeFailedBroker(created: BrowserProcessBroker, error: unknown): Promise<void> {
  try {
    await created.dispose()
  } catch (cleanupError) {
    throw new AggregateError([error, cleanupError], "Process activation cleanup failed")
  }
}
