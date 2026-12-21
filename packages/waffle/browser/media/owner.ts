import { GrantHandoff, mediaSessions } from "../grant-handoff.js"
import { allocateSharedControl, installSharedControlAllocator } from "../../memory/control.js"
import {
  SharedMemoryAdmissionError,
  bytes,
  type BufferCharge,
  type RuntimeReservations,
} from "../../memory/reservations.js"
import {
  GrantRevocation,
  OPEN_CONTROL_BYTES,
  OpenClaim,
  OpenControl,
  OpenStatus,
  READER_CONTROL_BYTES,
  RECORD_RING_HEADER_BYTES,
} from "../display/protocol.js"
import {
  createServiceReaders,
  type JoinedServiceReaders,
  type ServiceReaderFence,
} from "../display/service-readers.js"
import { GPU_TERMINAL } from "../gpu/protocol.js"
import { RecordRing } from "../gpu/ring.js"
import {
  GPU_COMMAND_HEADER_BYTES,
  GPU_COMPLETION_HEADER_BYTES,
} from "../display/generated/graphics-layout.js"
import {
  createModuleWorker,
  RuntimeService,
  serviceWorkerSource,
  type WorkerSource,
} from "../worker/source.js"
import { MediaArena } from "./arena.js"
import {
  FIRST_MEDIA_CLAIM,
  MEDIA_ARENA_LAYOUT,
  MEDIA_ERRNO,
  MEDIA_LIMITS,
  MediaArenaRole,
  MediaServiceMessageType,
  SHARED_MEDIA_CONNECTION_ID,
  type MediaConnection,
  type MediaGrant,
  type SharedMediaBacking,
} from "./protocol.js"
import type { MediaServiceReply, MediaServiceRequest } from "./service.js"
import { MediaThreadPorts, type MediaThreadPort } from "./thread-ports.js"

export type { MediaGrant } from "./protocol.js"

/** Minimal Worker interface accepted by `createMediaOwner` for standalone and test injection. */
export interface MediaWorkerLike {
  postMessage(message: MediaServiceRequest): void
  terminate(): void | Promise<void>
  onmessage: ((event: { readonly data: unknown }) => void) | null
  onerror: ((event: unknown) => void) | null
}

export interface MediaGrantOptions {
  readonly commandBytes?: number
  readonly replyBytes?: number
  readonly uploadArenaBytes?: number
  readonly downloadArenaBytes?: number
}

interface OwnedMediaGrantOptions extends MediaGrantOptions {
  /** Marks allocated SAB charges as externally exposed (retiring on GC after positive proofs). */
  readonly exposed?: boolean
  /** Typed test seam permitting smaller arenas for deterministic strip-readback tests. */
  readonly allowSmallTestArena?: boolean
}

export interface MediaGuestStopOutcome {
  readonly serviceProven: boolean
  readonly guestProven: boolean
  readonly everPosted: boolean
  readonly exposed: boolean
}

/** Extended standalone grant handle with typed ledger-settlement hooks for tests and broker integration. */
export interface OwnedMediaGrant extends MediaGrant {
  readonly connection: MediaConnection
  readonly charges: readonly BufferCharge[]
  /** The first attachment uses connection.port. Siblings transfer their own ports with the same backing. */
  attachThread(): MediaThreadPort
  /** Mark every backing exposed before handing a connection to an external Worker. */
  exposeCharges(): void
  serviceProven(): boolean
  /** Applies the broker attachment-epoch refund/debt policy once guest Workers settle. */
  settleGuestStop(outcome: Omit<MediaGuestStopOutcome, "serviceProven">): void
}

export interface MediaOwnerOptions {
  readonly reservations?: RuntimeReservations
  readonly bounded?: boolean
  readonly worker?: WorkerSource
  readonly workerFactory?: () => MediaWorkerLike
  readonly retireTimeoutMs?: number
  readonly joinTimeoutMs?: number
}

/** Public media facade returned by `runtime.media()` without internal ledger controls. */
export interface RuntimeMedia {
  grant(options?: MediaGrantOptions): MediaGrant
  createMediaSession(options?: MediaGrantOptions): MediaSession
  readonly workerStarted: boolean
}

export interface MediaSession {
  grant(): MediaGrant
  dispose(): void
}

/** Internal standalone media surface returning `OwnedMediaGrant` handles with exact-proof hooks. */
export interface OwnedRuntimeMedia {
  grant(options?: OwnedMediaGrantOptions): OwnedMediaGrant
  createMediaSession(options?: OwnedMediaGrantOptions): OwnedMediaSession
  readonly workerStarted: boolean
}

export interface OwnedMediaSession {
  grant(): OwnedMediaGrant
  dispose(): void
}

export interface MediaOwner {
  readonly media: OwnedRuntimeMedia
  readonly publicMedia: RuntimeMedia
  retained(): boolean
  suspend(): void
  dispose(): Promise<void>
}

interface AllocatedBuffer {
  readonly sab: SharedArrayBuffer
  readonly charge: BufferCharge | undefined
}

interface GrantRecord {
  readonly id: number
  readonly revocation: Int32Array
  readonly control: Int32Array
  readonly shared: SharedMediaBacking
  readonly ports: MediaThreadPorts
  readonly charges: BufferCharge[]
  exposed: boolean
  state: "live" | "revoking" | "retired"
  workerHost: ServiceHostState | undefined
  cancelPending: boolean
  serviceProven: boolean
  settledCharges: boolean
  readonly retiredPromise: Promise<void>
  readonly resolveRetired: () => void
}

interface ServiceHostState {
  readonly incarnation: number
  readonly fence: ServiceReaderFence
  readonly fenceCharge: BufferCharge | undefined
  readonly worker: MediaWorkerLike
  phase: "live" | "closing" | "joined" | "retained"
  readonly grantsOnWorker: Set<GrantRecord>
  cleanupResolve: (() => void) | undefined
  cleanupReject: ((error: unknown) => void) | undefined
  forcedRetirement: Promise<void> | undefined
}

const JOIN_TIMEOUT_SENTINEL = Symbol("media-join-timeout")

/**
 * Applies the canonical `ThreadAttachmentEpoch` charge policy for media fixed SABs:
 * - Never-posted (`!everPosted`): immediate `undefer()` + `release()`.
 * - Positive proofs (`serviceProven && guestProven`): `undefer()` ALL deferred charges
 *   (both private and exposed), and `release()` immediately ONLY unexposed private charges.
 * - Any unproven proof (`!serviceProven || !guestProven`): `unproven()` on all charges (permanent debt).
 */
export function settleMediaCharges(
  charges: readonly BufferCharge[],
  outcome: MediaGuestStopOutcome,
): void {
  if (!outcome.everPosted) {
    for (const charge of charges) {
      charge.undefer()
      charge.release()
    }
    return
  }
  if (!outcome.serviceProven || !outcome.guestProven) {
    for (const charge of charges) charge.unproven()
    return
  }
  for (const charge of charges) {
    charge.undefer()
    if (!outcome.exposed) charge.release()
  }
}

function validatePowerOfTwo(value: number, min: number, max: number, label: string): number {
  if (!Number.isInteger(value) || value < min || value > max || (value & (value - 1)) !== 0)
    throw new RangeError(`Invalid ${label}`)
  return value
}

function validateArenaSize(
  value: number,
  min: number,
  max: number,
  allowSmall: boolean,
  label: string,
): number {
  const floor = allowSmall ? MEDIA_ARENA_LAYOUT.dataOffset + 4096 : min
  if (!Number.isInteger(value) || value < floor || value > max || value % 64 !== 0)
    throw new RangeError(`Invalid ${label}`)
  return value
}

function allocateTracked(
  reservations: RuntimeReservations | undefined,
  length: number,
  allocated: AllocatedBuffer[],
): SharedArrayBuffer {
  if (!reservations) {
    const sab = allocateSharedControl(length)
    allocated.push({ sab, charge: undefined })
    return sab
  }
  const sab = reservations.buffer("control", { kind: "fixed-buffer", length: bytes(length) })
  const charge = reservations.charge("control", sab)
  allocated.push({ sab, charge })
  return sab
}

function exposeGrant(grant: GrantRecord): void {
  if (grant.exposed) return
  grant.exposed = true
  for (const charge of grant.charges) charge.expose()
}

function publicGrantOptions(options: MediaGrantOptions = {}): MediaGrantOptions {
  const { commandBytes, replyBytes, uploadArenaBytes, downloadArenaBytes } = options
  return { commandBytes, replyBytes, uploadArenaBytes, downloadArenaBytes }
}

function rollbackAllocated(allocated: readonly AllocatedBuffer[]): void {
  for (const item of allocated) {
    item.charge?.release()
  }
}

const handoff = new GrantHandoff<MediaGrant, OwnedMediaGrant>((grant) => {
  grant.connection.port.close()
  grant.settleGuestStop({ everPosted: false, guestProven: true, exposed: false })
})

/** Private handoff. The claimant must settle charges after guest and service retirement. */
export function claimMediaGrant(grant: MediaGrant): OwnedMediaGrant {
  return handoff.claim(grant)
}

function clearOpeningClaim(control: Int32Array): void {
  const claim = Atomics.load(control, OpenControl.claim)
  if (claim > FIRST_MEDIA_CLAIM) return
  Atomics.compareExchange(control, OpenControl.claim, claim, OpenClaim.unopened)
  Atomics.notify(control, OpenControl.claim)
}

function publishGrantTerminal(grant: GrantRecord, reason: number): void {
  Atomics.store(grant.revocation, GrantRevocation.flag, GrantRevocation.revoked)
  Atomics.notify(grant.revocation, GrantRevocation.flag)
  Atomics.store(grant.control, OpenControl.reason, reason)
  const errno = reason === GPU_TERMINAL.resource ? MEDIA_ERRNO.nomem : MEDIA_ERRNO.pipe
  let prior = Atomics.load(grant.control, OpenControl.status)
  while (prior >= 0) {
    const observed = Atomics.compareExchange(grant.control, OpenControl.status, prior, errno)
    if (observed === prior) break
    prior = observed
  }
  Atomics.notify(grant.control, OpenControl.status)
  try {
    const commands = new RecordRing(grant.shared.commands, GPU_COMMAND_HEADER_BYTES)
    const replies = new RecordRing(grant.shared.replies, GPU_COMPLETION_HEADER_BYTES)
    commands.terminate(reason)
    replies.terminate(reason)
    new MediaArena(grant.shared.uploadArena, MediaArenaRole.UPLOAD, false).mirrorTerminal(reason)
    new MediaArena(grant.shared.downloadArena, MediaArenaRole.DOWNLOAD, false).mirrorTerminal(
      reason,
    )
  } catch {
    /* Ignore already-corrupted rings during forced terminal broadcast. */
  }
}

function waitWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<T | typeof JOIN_TIMEOUT_SENTINEL> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(JOIN_TIMEOUT_SENTINEL), timeoutMs)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error: unknown) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

function createMediaWorker(worker: WorkerSource | undefined): MediaWorkerLike {
  return createModuleWorker(
    serviceWorkerSource(RuntimeService.Media, worker),
  ) as unknown as MediaWorkerLike
}

/**
 * Page-owned media service controller.
 * - Spawns zero Workers until the first granted guest `open()`.
 * - Separates service retirement (`grant.retired()`) from guest Worker physical-stop proofs.
 * - Enforces healthy retirement + cleanup acks before `fence.close() -> await closed.join() -> closed.accepts(proof) -> terminate()`.
 * - On forced timeout or crash, closes admission, publishes terminal state to every connection on the Worker,
 *   races `closed.join()` against a separate bounded join timeout, never synthesizes a proof,
 *   marks all affected charges `unproven()`, and terminates the Worker without hanging.
 */
export function createMediaOwner(
  checkLive: () => void = () => {},
  options: MediaOwnerOptions = {},
): MediaOwner {
  const serviceWorker = options.worker
  const retireTimeoutMs = options.retireTimeoutMs ?? MEDIA_LIMITS.defaultRetireTimeoutMs
  const joinTimeoutMs = options.joinTimeoutMs ?? MEDIA_LIMITS.defaultJoinTimeoutMs
  const bounded = options.bounded ?? options.reservations?.snapshot().platform.kind === "bounded"
  const grants = new Map<number, GrantRecord>()
  let nextGrantId = 1
  let nextIncarnation = 1
  let host: ServiceHostState | undefined
  let disposed = false
  let retained = false
  let disposal: Promise<void> | undefined

  const assertLive = (): void => {
    checkLive()
    if (disposed) throw new Error("Media owner disposed")
  }

  const finalizeGrant = (grant: GrantRecord, proven: boolean): void => {
    if (grant.state === "retired") return
    grant.state = "retired"
    grant.serviceProven = proven
    if (!proven && !grant.settledCharges) {
      for (const charge of grant.charges) charge.unproven()
    }
    Atomics.store(grant.revocation, GrantRevocation.flag, GrantRevocation.revoked)
    Atomics.notify(grant.revocation, GrantRevocation.flag)
    grant.ports.revokeAll()
    grant.workerHost?.grantsOnWorker.delete(grant)
    grant.workerHost = undefined
    grants.delete(grant.id)
    grant.resolveRetired()
  }

  const forceFailService = (target: ServiceHostState, reason: string): Promise<void> => {
    if (target.forcedRetirement) return target.forcedRetirement
    target.phase = "closing"
    retained = true
    const closed = target.fence.close()

    // Reject any pending healthy cleanup waiter.
    target.cleanupReject?.(new Error(reason))
    target.cleanupResolve = undefined
    target.cleanupReject = undefined

    // Immediately wake every connection sharing this Worker with terminal service state.
    for (const grant of Array.from(target.grantsOnWorker)) {
      publishGrantTerminal(grant, GPU_TERMINAL.service)
    }

    target.forcedRetirement = (async () => {
      let joinProof: JoinedServiceReaders | undefined
      try {
        const raced = await waitWithTimeout(closed.join(), joinTimeoutMs)
        if (raced !== JOIN_TIMEOUT_SENTINEL && closed.accepts(raced)) {
          joinProof = raced
        }
      } catch {
        joinProof = undefined
      }

      // Never synthesize a join proof. Mark all un-acked grants and affected charges unproven.
      for (const grant of Array.from(target.grantsOnWorker)) {
        grant.cancelPending = false
        if (grant.state === "retired" && joinProof !== undefined) continue
        if (!grant.settledCharges) {
          for (const charge of grant.charges) charge.unproven()
        }
        finalizeGrant(grant, false)
      }
      if (joinProof === undefined) {
        target.fenceCharge?.unproven()
      }
      target.grantsOnWorker.clear()
      target.phase = "retained"
      retained = true
      try {
        await target.worker.terminate()
      } catch {
        /* Best-effort terminate on forced failure; charges remain retained as unproven debt. */
      }
      if (joinProof !== undefined) {
        target.fenceCharge?.release()
      }
      if (host === target) host = undefined
    })()
    return target.forcedRetirement
  }

  const allocateFence = (): {
    readonly fence: ServiceReaderFence
    readonly fenceCharge: BufferCharge | undefined
  } => {
    if (!options.reservations) return { fence: createServiceReaders(), fenceCharge: undefined }
    const restore = installSharedControlAllocator((length) =>
      options.reservations!.buffer("control", { kind: "fixed-buffer", length: bytes(length) }),
    )
    try {
      const fence = createServiceReaders()
      const fenceCharge = options.reservations.charge("control", fence.bootstrap)
      return { fence, fenceCharge }
    } finally {
      restore()
    }
  }

  const ensureWorker = ():
    | { readonly ok: true; readonly host: ServiceHostState }
    | { readonly ok: false; readonly reason: number } => {
    if (host && host.phase === "live") return { ok: true, host }
    let fence: ServiceReaderFence
    let fenceCharge: BufferCharge | undefined
    try {
      const allocated = allocateFence()
      fence = allocated.fence
      fenceCharge = allocated.fenceCharge
    } catch (error) {
      const reason =
        error instanceof SharedMemoryAdmissionError ? GPU_TERMINAL.resource : GPU_TERMINAL.service
      return { ok: false, reason }
    }
    let worker: MediaWorkerLike | undefined
    try {
      worker = options.workerFactory ? options.workerFactory() : createMediaWorker(serviceWorker)
      const incarnation = nextIncarnation++
      const state: ServiceHostState = {
        incarnation,
        fence,
        fenceCharge,
        worker,
        phase: "live",
        grantsOnWorker: new Set(),
        cleanupResolve: undefined,
        cleanupReject: undefined,
        forcedRetirement: undefined,
      }
      worker.onmessage = (event) => handleServiceReply(state, event.data as MediaServiceReply)
      worker.onerror = () => {
        void forceFailService(state, "Media service worker crashed")
      }
      host = state
      try {
        if (serviceWorker !== undefined) fenceCharge?.expose()
        worker.postMessage({
          type: MediaServiceMessageType.BOOTSTRAP,
          readers: fence.bootstrap,
          incarnation,
          bounded,
        })
      } catch {
        void forceFailService(state, "Failed to post media bootstrap message")
      }
      return { ok: true, host: state }
    } catch {
      fenceCharge?.release()
      if (worker) {
        try {
          void worker.terminate()
        } catch {
          /* Best-effort Worker rollback after startup failure. */
        }
      }
      return { ok: false, reason: GPU_TERMINAL.service }
    }
  }

  const handleServiceReply = (target: ServiceHostState, reply: MediaServiceReply): void => {
    if (!reply || typeof reply !== "object" || !("type" in reply)) return
    switch (reply.type) {
      case MediaServiceMessageType.RETIRED: {
        const grant = grants.get(reply.grant)
        if (!grant || grant.workerHost !== target) return
        target.grantsOnWorker.delete(grant)
        finalizeGrant(grant, true)
        return
      }
      case MediaServiceMessageType.RETIREMENT_FAILED: {
        const grant = grants.get(reply.grant)
        if (!grant || grant.workerHost !== target) return
        target.grantsOnWorker.delete(grant)
        finalizeGrant(grant, false)
        return
      }
      case MediaServiceMessageType.DISPOSED: {
        const resolve = target.cleanupResolve
        const reject = target.cleanupReject
        target.cleanupResolve = undefined
        target.cleanupReject = undefined
        if (reply.failed) reject?.(new Error("Media service reported failed cleanup"))
        else resolve?.()
        return
      }
      case MediaServiceMessageType.CLOSED: {
        const grant = grants.get(reply.grant)
        if (!grant || grant.workerHost !== target || !grant.cancelPending) return
        grant.cancelPending = false
        // Keep revoking/non-live grants attached to their Worker until RETIRED settles them.
        if (
          grant.state !== "live" ||
          target.phase !== "live" ||
          Atomics.load(grant.control, OpenControl.status) !== OpenStatus.pending
        )
          return
        target.grantsOnWorker.delete(grant)
        grant.workerHost = undefined
        grant.ports.releaseOpener()
        clearOpeningClaim(grant.control)
        return
      }
      case MediaServiceMessageType.OPENED:
        return
    }
  }

  const revokeGrant = (grant: GrantRecord): void => {
    if (grant.state !== "live") return
    grant.state = "revoking"
    grant.ports.revokeAll()
    Atomics.store(grant.revocation, GrantRevocation.flag, GrantRevocation.revoked)
    Atomics.notify(grant.revocation, GrantRevocation.flag)
    const target = grant.workerHost
    // Only a truly never-posted grant may settle immediately as service-proven.
    if (!target) {
      finalizeGrant(grant, true)
      return
    }
    // Revocation is visible now. A forwarding Worker can call dispose() inside its
    // OPEN post. Let that post return or fail before the service can see REVOKE.
    queueMicrotask(() => retirePostedGrant(grant, target))
  }

  const retirePostedGrant = (grant: GrantRecord, target: ServiceHostState): void => {
    if (grant.state === "retired") return
    if (target.phase !== "live") {
      // Bound to a closing/failed Worker: wait for forced retirement to settle it as failed,
      // or mark unproven immediately if that Worker already finished failing.
      if (!target.forcedRetirement) finalizeGrant(grant, false)
      return
    }
    try {
      target.worker.postMessage({ type: MediaServiceMessageType.REVOKE, grant: grant.id })
    } catch {
      void forceFailService(target, "Failed to post media grant revocation")
      return
    }
    // Bound wait for healthy grant retirement ack.
    void waitWithTimeout(grant.retiredPromise, retireTimeoutMs).then((res) => {
      if (res === JOIN_TIMEOUT_SENTINEL && grant.state !== "retired") {
        void forceFailService(target, "Timed out waiting for media grant retirement ack")
      }
    })
  }

  const openConnection = (grant: GrantRecord): void => {
    const started = ensureWorker()
    // A supplied factory or bootstrap post can revoke the session synchronously.
    if (disposed || grant.state !== "live") return
    if (!started.ok) {
      publishGrantTerminal(grant, started.reason)
      return
    }
    const target = started.host
    if (target.phase !== "live") {
      publishGrantTerminal(grant, GPU_TERMINAL.service)
      return
    }
    grant.cancelPending = false
    grant.workerHost = target
    target.grantsOnWorker.add(grant)
    try {
      if (serviceWorker !== undefined) exposeGrant(grant)
      target.worker.postMessage({
        type: MediaServiceMessageType.OPEN,
        grant: grant.id,
        shared: grant.shared,
      })
    } catch {
      void forceFailService(target, "Failed to post media open to service worker")
    }
  }

  const cancelOpen = (grant: GrantRecord): void => {
    const claim = Atomics.load(grant.control, OpenControl.claim)
    if (grant.cancelPending || claim === OpenClaim.open || claim === OpenClaim.closed) return
    const target = grant.workerHost
    if (!target) {
      if (grant.state === "live") {
        clearOpeningClaim(grant.control)
      }
      return
    }
    grant.cancelPending = true
    if (target.phase !== "live") {
      publishGrantTerminal(grant, GPU_TERMINAL.service)
      return
    }
    try {
      target.worker.postMessage({
        type: MediaServiceMessageType.CANCEL_OPEN,
        grant: grant.id,
        id: SHARED_MEDIA_CONNECTION_ID,
      })
    } catch {
      void forceFailService(target, "Failed to post media cancel-open")
    }
  }

  const closeConnection = (grant: GrantRecord): void => {
    if (grant.workerHost?.phase !== "live") return
    const target = grant.workerHost
    try {
      target.worker.postMessage({
        type: MediaServiceMessageType.CLOSE,
        grant: grant.id,
        id: SHARED_MEDIA_CONNECTION_ID,
      })
    } catch {
      void forceFailService(target, "Failed to post media close")
    }
  }

  const createOwnedGrant = (grantOptions: OwnedMediaGrantOptions = {}): OwnedMediaGrant => {
    assertLive()
    const allowSmall = Boolean(grantOptions.allowSmallTestArena)
    const commandBytes = validatePowerOfTwo(
      grantOptions.commandBytes ?? MEDIA_LIMITS.defaultCommandBytes,
      4096,
      16 * 1024 * 1024,
      "media commandBytes",
    )
    const replyBytes = validatePowerOfTwo(
      grantOptions.replyBytes ?? MEDIA_LIMITS.defaultReplyBytes,
      4096,
      16 * 1024 * 1024,
      "media replyBytes",
    )
    const uploadArenaBytes = validateArenaSize(
      grantOptions.uploadArenaBytes ?? MEDIA_LIMITS.defaultUploadArenaBytes,
      MEDIA_LIMITS.minUploadArenaBytes,
      MEDIA_LIMITS.maxUploadArenaBytes,
      allowSmall,
      "media uploadArenaBytes",
    )
    const downloadArenaBytes = validateArenaSize(
      grantOptions.downloadArenaBytes ?? MEDIA_LIMITS.defaultDownloadArenaBytes,
      MEDIA_LIMITS.minDownloadArenaBytes,
      MEDIA_LIMITS.maxDownloadArenaBytes,
      allowSmall,
      "media downloadArenaBytes",
    )

    const exposed = grantOptions.exposed
    const allocated: AllocatedBuffer[] = []
    const ports = new MediaThreadPorts({
      claim: () => Atomics.load(record.control, OpenControl.claim),
      closed: () => Atomics.load(record.control, OpenControl.claim) === OpenClaim.closed,
      open: () => openConnection(record),
      cancel: () => cancelOpen(record),
      close: () => closeConnection(record),
      invalidOpen: () => publishGrantTerminal(record, GPU_TERMINAL.protocol),
    })
    let revocationSab: SharedArrayBuffer
    let controlSab: SharedArrayBuffer
    let readerControlSab: SharedArrayBuffer
    let commandsSab: SharedArrayBuffer
    let repliesSab: SharedArrayBuffer
    let uploadSab: SharedArrayBuffer
    let downloadSab: SharedArrayBuffer
    try {
      revocationSab = allocateTracked(options.reservations, 64, allocated)
      controlSab = allocateTracked(options.reservations, OPEN_CONTROL_BYTES, allocated)
      readerControlSab = allocateTracked(options.reservations, READER_CONTROL_BYTES, allocated)
      commandsSab = allocateTracked(
        options.reservations,
        RECORD_RING_HEADER_BYTES + commandBytes,
        allocated,
      )
      repliesSab = allocateTracked(
        options.reservations,
        RECORD_RING_HEADER_BYTES + replyBytes,
        allocated,
      )
      uploadSab = allocateTracked(options.reservations, uploadArenaBytes, allocated)
      downloadSab = allocateTracked(options.reservations, downloadArenaBytes, allocated)
      // Initialize directional arena headers before handing SABs out.
      new MediaArena(uploadSab, MediaArenaRole.UPLOAD, true)
      new MediaArena(downloadSab, MediaArenaRole.DOWNLOAD, true)
    } catch (error) {
      ports.revokeAll()
      ports.initialPort.close()
      rollbackAllocated(allocated)
      throw error
    }

    const charges: BufferCharge[] = []
    for (const item of allocated) {
      if (!item.charge) continue
      item.charge.defer()
      charges.push(item.charge)
    }

    let resolveRetired!: () => void
    const retiredPromise = new Promise<void>((resolve) => {
      resolveRetired = resolve
    })
    const shared: SharedMediaBacking = Object.freeze({
      id: SHARED_MEDIA_CONNECTION_ID,
      control: controlSab,
      readerControl: readerControlSab,
      commands: commandsSab,
      replies: repliesSab,
      uploadArena: uploadSab,
      downloadArena: downloadSab,
    })
    const record: GrantRecord = {
      id: nextGrantId++,
      revocation: new Int32Array(
        revocationSab,
        0,
        revocationSab.byteLength / Int32Array.BYTES_PER_ELEMENT,
      ),
      control: new Int32Array(controlSab, 0, OPEN_CONTROL_BYTES / Int32Array.BYTES_PER_ELEMENT),
      shared,
      ports,
      charges,
      exposed: false,
      state: "live",
      workerHost: undefined,
      cancelPending: false,
      serviceProven: false,
      settledCharges: false,
      retiredPromise,
      resolveRetired,
    }
    if (exposed) exposeGrant(record)
    grants.set(record.id, record)

    const connection: MediaConnection = Object.freeze({
      port: ports.initialPort,
      claimToken: FIRST_MEDIA_CLAIM,
      revocation: revocationSab,
      shared,
    })

    return {
      id: record.id,
      connection,
      charges,
      attachThread: () => ports.attach(),
      exposeCharges: () => exposeGrant(record),
      dispose: () => revokeGrant(record),
      retired: () => record.retiredPromise,
      serviceProven: () => record.serviceProven,
      settleGuestStop: (guestOutcome) => {
        if (record.settledCharges) return
        record.settledCharges = true
        settleMediaCharges(record.charges, {
          serviceProven: record.serviceProven,
          guestProven: guestOutcome.guestProven,
          everPosted: guestOutcome.everPosted,
          exposed: guestOutcome.exposed || record.exposed,
        })
      },
    }
  }

  const createPublicGrant = (options: MediaGrantOptions = {}): MediaGrant => {
    const owned = createOwnedGrant(publicGrantOptions(options))
    return handoff.publish(owned, { id: owned.id })
  }

  const createSessionWith = <TGrant extends MediaGrant>(
    mint: (opts?: MediaGrantOptions) => TGrant,
    sessionOptions?: MediaGrantOptions,
  ): { grant(): TGrant; dispose(): void } => {
    assertLive()
    const active = new Set<TGrant>()
    let sessionDisposed = false
    return {
      grant() {
        assertLive()
        if (sessionDisposed) throw new Error("Media session disposed")
        const g = mint(sessionOptions)
        active.add(g)
        void g.retired().then(() => active.delete(g))
        return g
      },
      dispose() {
        if (sessionDisposed) return
        sessionDisposed = true
        for (const g of Array.from(active)) g.dispose()
        active.clear()
      },
    }
  }

  const createOwnedSession = (sessionOptions?: OwnedMediaGrantOptions): OwnedMediaSession =>
    createSessionWith(createOwnedGrant, sessionOptions)

  const createPublicSession = (sessionOptions?: MediaGrantOptions): MediaSession => {
    const session = createSessionWith(createPublicGrant, publicGrantOptions(sessionOptions))
    return mediaSessions.publish(session, publicMedia, () => claimMediaGrant(session.grant()))
  }

  const requestHealthyCleanup = (target: ServiceHostState): Promise<void> => {
    const cleanupPromise = new Promise<void>((resolve, reject) => {
      target.cleanupResolve = resolve
      target.cleanupReject = reject
    })
    try {
      target.worker.postMessage({ type: MediaServiceMessageType.DISPOSE })
    } catch {
      target.cleanupResolve = undefined
      target.cleanupReject = undefined
      return Promise.reject(new Error("Failed to post media dispose request"))
    }
    return waitWithTimeout(cleanupPromise, retireTimeoutMs).then((result) => {
      if (result === JOIN_TIMEOUT_SENTINEL) {
        throw new Error("Timed out waiting for healthy media service cleanup ack")
      }
    })
  }

  const retireHealthyService = async (target: ServiceHostState): Promise<void> => {
    if (target.forcedRetirement) {
      await target.forcedRetirement
      throw new Error("Media service forced retirement during dispose")
    }
    try {
      await requestHealthyCleanup(target)
    } catch (error) {
      await forceFailService(
        target,
        error instanceof Error ? error.message : "Media service cleanup failed",
      )
      throw error
    }
    if (target.forcedRetirement) {
      await target.forcedRetirement
      throw new Error("Media service failed before fence join")
    }
    // Healthy path: ONLY close the fence AFTER retirement and cleanup acks arrived.
    target.phase = "closing"
    const closed = target.fence.close()
    const raced = await waitWithTimeout(closed.join(), joinTimeoutMs)
    if (raced === JOIN_TIMEOUT_SENTINEL || !closed.accepts(raced)) {
      await forceFailService(target, "Media service reader fence join failed or timed out")
      throw new Error("Media service reader fence join failed")
    }
    target.phase = "joined"
    await target.worker.terminate()
    target.fenceCharge?.release()
    if (host === target) host = undefined
  }

  const suspend = (): void => {
    disposed = true
    for (const grant of Array.from(grants.values())) revokeGrant(grant)
  }

  const media: OwnedRuntimeMedia = Object.freeze({
    grant: createOwnedGrant,
    createMediaSession: createOwnedSession,
    get workerStarted(): boolean {
      return host !== undefined
    },
  })

  const publicMedia: RuntimeMedia = Object.freeze({
    grant: createPublicGrant,
    createMediaSession: createPublicSession,
    get workerStarted(): boolean {
      return host !== undefined
    },
  })

  return {
    media,
    publicMedia,
    retained: () => retained || (host !== undefined && host.phase !== "joined"),
    suspend,
    dispose(): Promise<void> {
      if (disposal) return disposal
      const activeGrants = Array.from(grants.values())
      suspend()
      disposal = (async () => {
        const grantsRetiring = Promise.all(activeGrants.map((g) => g.retiredPromise))
        const grantsWait = await waitWithTimeout(grantsRetiring, retireTimeoutMs)
        // A factory can call dispose() before it returns the Worker to ensureWorker.
        const target = host
        if (grantsWait === JOIN_TIMEOUT_SENTINEL && target) {
          await forceFailService(target, "Timed out waiting for media grants to retire")
          throw new Error("Timed out waiting for media grants to retire")
        }
        if (target) {
          await retireHealthyService(target)
        }
      })()
      void disposal.catch(() => {})
      return disposal
    },
  }
}
