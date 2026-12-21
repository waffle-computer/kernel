import type {
  Descriptor,
  DescriptorTable,
  DescriptorRights,
  OpenDescription,
  Stream,
} from "../../core/descriptors.js"
import { requireBootstrapClaim } from "../../core/control/bootstrap-claim.ts"
import type { SourceSlot } from "../../core/fd-numbering.js"
import { Int32ArrayConstructor, isInstance, isSharedArrayBuffer } from "../intrinsics.ts"
import { omittedOr } from "../../core/control/omitted.js"
import { initializeCommandExec } from "../command-transfer.js"
import { ProcessIdentityAllocator } from "../identity.js"
import {
  confirmDirectoryProcess,
  createDirectory,
  directorySlots,
  directoryState,
  wakeDirectory,
  directoryDomainId,
  reserveDirectoryProcess,
} from "../directory.js"
import {
  OwnerAttachmentPort,
  type AttachmentPortMessage,
  type SpawnAttachment,
} from "./attachment.js"
import type { OwnerSpawnRequest } from "./spawn.js"
import type { SharedControlAllocator } from "../../memory/control.js"
import type { PipePublicationRegistryHandle } from "../pipes.js"
import type { SignalClaim, SignalView } from "../signals.js"
import type { ProcOperation } from "./proc-operation.js"
import {
  checkedProcessCwd,
  type CommandPrograms,
  type ExecRequest,
  FIRST_IMAGE_GENERATION,
  JobLifetime,
  type ProcessCompletionKind,
  type ProcessKind,
  ROOT_PROCESS_CWD,
} from "../types.js"

export interface WorkerDescriptorBinding extends DescriptorRights {
  fd: number
  reference: number
  /**
   * The kernel slot an exec's descriptor came from. The kernel gives the successor the exported
   * stream only while that slot is unchanged.
   */
  sourceSlot?: SourceSlot
}

/** A token owns one retained process endpoint, not a second reference on deserialization.
 * import() may run in both controller and worker; its release must therefore be idempotent.
 * File/terminal adapters supply their own cloneable resource token and shared lifetime.
 */
export interface WorkerDescriptorCodec {
  export(descriptor: Descriptor, pid: number): unknown
  import(token: unknown, pid: number): OpenDescription
  discard(token: unknown): void
}

export interface WorkerProcessTransport {
  readonly kind: "directory"
  /** The Worker image's claim word on a bootstrap's own transport; see bootstrap-claim. */
  readonly bootstrapClaim?: SharedArrayBuffer
  readonly generation: number
  readonly commandTransfer?: SharedArrayBuffer
  directory: SharedArrayBuffer
  readonly lifetime: SharedArrayBuffer
  identity: SharedArrayBuffer
  slot: number
  pid: number
  bindings: WorkerDescriptorBinding[]
  resources: unknown[]
  /** Initial process working directory metadata, updated by exact exec staging from the live kernel cwd. */
  cwd: string
  /** Exact-table descriptor policy: do not synthesize stdio or default preopens. */
  readonly exactDescriptors?: boolean
  /** Resolved process-tree label, kept across exec and inherited by children. */
  readonly cgroup?: string
  readonly hostPrograms?: CommandPrograms
  /** Host adapter context, such as an independently reserved filesystem identity. */
  data?: unknown
}

/** Read only after awaited root adoption, or from a broker-produced child request. */
export function workerProcessPipeRegistry(
  transport: WorkerProcessTransport,
): PipePublicationRegistryHandle {
  requireBootstrapClaim(transport)
  const data = transport.data
  if (!data || typeof data !== "object" || !("pipeRegistry" in data))
    throw new TypeError("Worker bootstrap requires the admitted root pipe registry")
  const registry = data.pipeRegistry
  if (
    !registry ||
    typeof registry !== "object" ||
    !("buffer" in registry) ||
    !isSharedArrayBuffer(registry.buffer) ||
    !("wake" in registry) ||
    !isInstance(registry.wake, Int32ArrayConstructor) ||
    !("processCapacity" in registry) ||
    typeof registry.processCapacity !== "number" ||
    !("cellsPerProcess" in registry) ||
    typeof registry.cellsPerProcess !== "number"
  )
    throw new TypeError("Invalid admitted pipe registry")
  return {
    buffer: registry.buffer,
    wake: registry.wake,
    processCapacity: registry.processCapacity,
    cellsPerProcess: registry.cellsPerProcess,
  }
}

/** The `type` of every message a guest Worker sends its page for a process operation. */
export const WORKER_PROCESS_MESSAGE = "runtime-proc"

/** A message that only says the sender let go of something it asked for. Nothing answers it. */
export type WorkerProcessNotice = Extract<
  WorkerProcessMessage,
  {
    operation:
      | typeof ProcOperation.EXEC_ACCESS_CANCEL
      | typeof ProcOperation.EXEC_WITHDRAW
      | typeof ProcOperation.EXEC_ABANDON
  }
>

type BodyOf<Message> = Message extends unknown ? Omit<Message, "type" | "transport"> : never
export type WorkerProcessNoticeBody = BodyOf<WorkerProcessNotice>

export type WorkerProcessMessage =
  | {
      type: typeof WORKER_PROCESS_MESSAGE
      operation: typeof ProcOperation.EXEC
      transport: WorkerProcessTransport
      request: ExecRequest
      /** The calling thread's CPU time, left to the new program only by the exec that wins. */
      threadCpuMicros: number
      /** The calling thread's number for this call. Every attempt of the call carries it. */
      call: number
      completion: SharedArrayBuffer
    }
  | {
      type: typeof WORKER_PROCESS_MESSAGE
      operation: typeof ProcOperation.SIGNAL | typeof ProcOperation.EXIT
      transport: WorkerProcessTransport
      targets: number[]
    }
  | {
      type: typeof WORKER_PROCESS_MESSAGE
      operation: typeof ProcOperation.REAP_JOB
      transport: WorkerProcessTransport
      job: number
    }
  | {
      type: typeof WORKER_PROCESS_MESSAGE
      operation: typeof ProcOperation.REAP_PROCESS
      transport: WorkerProcessTransport
    }
  | {
      type: typeof WORKER_PROCESS_MESSAGE
      operation: typeof ProcOperation.EXEC_ACCESS
      transport: WorkerProcessTransport
      path: string
      cwd: string
      completion: SharedArrayBuffer
    }
  | {
      type: typeof WORKER_PROCESS_MESSAGE
      operation: typeof ProcOperation.EXEC_ACCESS_CANCEL
      transport: WorkerProcessTransport
    }
  | {
      type: typeof WORKER_PROCESS_MESSAGE
      /**
       * Roll back the exec whose completion the sender cancelled. The call usually asks again, so it
       * keeps its download.
       */
      operation: typeof ProcOperation.EXEC_WITHDRAW
      transport: WorkerProcessTransport
    }
  | {
      type: typeof WORKER_PROCESS_MESSAGE
      /** A call that was withdrawn returned: let the download it kept go. */
      operation: typeof ProcOperation.EXEC_ABANDON
      transport: WorkerProcessTransport
      call: number
    }
  | {
      type: typeof WORKER_PROCESS_MESSAGE
      operation: typeof ProcOperation.FORK_EXEC_RESOLVE
      transport: WorkerProcessTransport
      requestId: number
      reservationPid: number
      executable: string
      cwd: string
      argv: string[]
      completion: SharedArrayBuffer
    }

export const workerProcessState = directoryState

export function workerProcessDirectoryId(transport: {
  readonly directory: SharedArrayBuffer
}): string {
  return directoryDomainId(transport.directory)
}

export function createWorkerProcessTransport(
  options: {
    pid?: number
    job?: number
    identity?: SharedArrayBuffer
    capacity?: number
    foreground?: boolean
    cwd?: string
    reaperPid?: number
  } = {},
): WorkerProcessTransport {
  const capacity = options.capacity ?? 1024
  const cwd = checkedProcessCwd(omittedOr(options.cwd, ROOT_PROCESS_CWD))
  if (!Number.isInteger(capacity) || capacity < 1 || capacity > 65536)
    throw new RangeError("invalid process directory capacity")
  const identities = new ProcessIdentityAllocator(options.identity)
  const pid = options.pid ?? identities.pid()
  const job = options.job ?? identities.job()
  identities.observePid(pid)
  identities.observeJob(job)
  const base = {
    directory: createDirectory(capacity, options.reaperPid ?? 0),
    identity: identities.buffer,
    slot: 0,
    pid,
    bindings: [] as WorkerProcessTransport["bindings"],
    resources: [] as unknown[],
    cwd,
  }
  return reserveWorkerTransportRecord(
    base,
    pid,
    0,
    job,
    pid,
    undefined,
    options.foreground ?? true,
    JobLifetime.INDEPENDENT,
    cwd,
  )
}

function reserveWorkerTransportRecord(
  transport: Pick<
    WorkerProcessTransport,
    "directory" | "slot" | "pid" | "identity" | "commandTransfer"
  >,
  pid: number,
  parentPid: number,
  job: number,
  jobOwner: number,
  jobSlot?: number,
  foreground = true,
  jobLifetime: JobLifetime = JobLifetime.INDEPENDENT,
  cwd = "/",
  processKind: ProcessKind = "process",
  cgroup?: string,
): WorkerProcessTransport {
  const reserved: WorkerProcessTransport = {
    ...reserveDirectoryProcess(
      transport,
      pid,
      parentPid,
      job,
      jobOwner,
      jobSlot,
      foreground,
      jobLifetime,
      processKind,
    ),
    generation: FIRST_IMAGE_GENERATION,
    identity: transport.identity,
    bindings: [],
    resources: [],
    cwd,
    ...(cgroup === undefined ? {} : { cgroup }),
  }
  if (!transport.commandTransfer) return reserved
  const scoped = { ...reserved, commandTransfer: transport.commandTransfer }
  initializeCommandExec(scoped)
  return scoped
}

export function wakeWorkerProcess(transport: WorkerProcessTransport, _slot = transport.slot): void {
  wakeDirectory(transport.directory)
}

/** Publish only after resource revocation, descriptor release and the host teardown fence. */
export const confirmWorkerProcessJob = confirmDirectoryProcess

export function workerProcessSlots(transport: WorkerProcessTransport): number[] {
  return directorySlots(transport.directory)
}

/**
 * The guest half of a process-owner channel: the image's own request area, the owner's doorbell
 * and its fault word. No port carries a spawn.
 */
export interface WorkerProcessOwner {
  readonly lane: SharedArrayBuffer
  readonly body: SharedArrayBuffer
  readonly doorbell: SharedArrayBuffer
  readonly fault: SharedArrayBuffer
  /** Coalesced doorbell kick port to ProcessOwner (present for runtime-owned images). */
  readonly kick?: MessagePort
  /** The image's attachment port: launch attachments and pipe notices, in posting order. */
  readonly attachments: { postMessage(message: AttachmentPortMessage): void }
}

/** A spawn as the owner request names it, and the launch attachment its page join needs. */
export interface OwnerSpawnPlan {
  readonly request: OwnerSpawnRequest
  readonly attachment?: SpawnAttachment
}

export interface WorkerSpawnDescription {
  readonly data?: Record<string, unknown>
  /** Describes descriptors without new references, as exec does. */
  readonly codec?: WorkerDescriptorCodec
  /** The owner created the child. */
  spawned?(): void
}

export interface WorkerExecTransfer {
  data?: unknown
  /** Describes descriptors without new references; the page retains the successor's own. */
  codec?: WorkerDescriptorCodec
}

/**
 * An image with a process owner names its signal claim, which its owner terminal transport takes;
 * an image without one has no such transport.
 */
export type WorkerProcessClientOptions = WorkerProcessClientBaseOptions & ImageOwnerOptions

export type ImageOwnerOptions =
  | { processOwner?: undefined; signalClaim?: undefined }
  | {
      /** This image's process-owner channel; without one the image cannot spawn. */
      processOwner: WorkerProcessOwner
      /** `SignalClaim.MAIN` only for the process's main image. */
      signalClaim: SignalClaim
    }

export interface WorkerProcessClientBaseOptions {
  transport: WorkerProcessTransport
  descriptors: DescriptorTable
  postMessage(message: WorkerProcessMessage): void
  codec: WorkerDescriptorCodec
  /** Spawn descriptions: the executor's adapter data and the describing codec. */
  describeSpawn?(processKind: ProcessKind): WorkerSpawnDescription
  /** Exec holds nothing of its own: the page stages the successor's descriptors. */
  prepareExec?(): WorkerExecTransfer
  registerRevocation?(hook: () => void): () => void
  /** Synchronously freeze shared endpoint cursors after default signal death is selected.
   * A shared pipe publication registry supplies this hook without entering the guest worker.
   */
  revokeProcess?(pid: number, transport: WorkerProcessTransport): void
  /** Active per-image signal view (swaps to local child transport during Phase 1 fork). */
  signalView?: SignalView
  createPipe?(): readonly [Stream, Stream]
  allocateShared?: SharedControlAllocator
  /** Page-owned per-image completion buffer reused across ordinary exec and child-mode forkExec. */
  execCompletion?: SharedArrayBuffer
  /** Per-thread park word woken by ProcessOwner replies, signals, and owner loss. */
  park?: Int32Array
  parkIfStopped?(): void
  /** Synchronously notify `waffle-fs` epoll watchers after a direct self-kill publishes `signal`. */
  onDirectSignal?(signal: number): void
}

/** An ordinary terminal outcome: an exit status, or the signal that ended the process. */
export interface WorkerExitRequest {
  readonly kind: ProcessCompletionKind
  readonly code: number
}

export function bindOwnerAttachmentPort(
  attachments: WorkerProcessOwner["attachments"],
  announce: () => void,
): OwnerAttachmentPort {
  return new OwnerAttachmentPort(attachments, announce)
}
