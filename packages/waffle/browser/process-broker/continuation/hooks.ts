import type {
  CompanionCacheOptions,
  CompanionModuleCache,
} from "../../../interrupt/companion-store.js"
import { bytes, type RuntimeReservations } from "../../../memory/reservations.js"
import type { PublicationProbe } from "../../../proc/owner/message-types.js"
import type { ThreadParkHold } from "../threads/park.js"
import type { WorkerImage } from "../worker-image.js"
import type {
  CapturedMemory,
  ContinuationProbe,
  RewindInterruptWitness,
} from "../../worker/contracts.js"
import { commandOwners } from "../../command-owner.js"
import type { BrowserProcessBroker } from "../../process-broker.js"

export interface ContinuationAttempt {
  readonly root: number
  readonly sourceImage: number
  readonly generation: number
  readonly id: number
  readonly pid: number
  readonly parentPid: number
  readonly contextKey: number
  readonly signal: AbortSignal
  permit(): number | undefined
  wakeParent(): void
  fail(error: Error): void
  expire(): void
  forwardReady(): void
  terminateParent(): Promise<void>
}
interface ContinuationSnapshot {
  readonly memory: CapturedMemory
  readonly bytes: number
  readonly transferredBytes: number
  readonly arena: number
  readonly generation: number
  readonly top: number
  readonly topChunk: number
}
type Barrier = (attempt: ContinuationAttempt) => Promise<void> | void
export interface ContinuationHooks {
  diagnostic?(event: import("../../../proc/owner/service-messages.js").RestoreDiagnostic): void
  readonly reserveSignal?: number
  readonly stopUnwindMs?: number
  readonly companionDeadlineMs?: number
  readonly companionSynthesize?: CompanionCacheOptions["synthesizeHook"]
  begin?(attempt: ContinuationAttempt): void
  readonly failParentRewind?: boolean
  readonly exitParent?: PublicationProbe
  readonly prepare?: Barrier
  readonly capture?: Barrier
  readonly beforeFinish?: Barrier
  readonly rewinding?: Barrier
  readonly rewindCheckpoint?: Barrier
  readonly afterGrant?: Barrier
  rewindWitness?(attempt: ContinuationAttempt, witness: RewindInterruptWitness): void
  readonly construct?: Barrier
  readonly post?: Barrier
  readonly ready?: Barrier
  snapshot?(attempt: ContinuationAttempt, snapshot: ContinuationSnapshot): Promise<void> | void
  rollback?(attempt: ContinuationAttempt, reason: Error): Promise<void> | void
  accepted?(attempt: ContinuationAttempt): void
  adopt?(attempt: ContinuationAttempt): void
  settled?(attempt: ContinuationAttempt, committed: boolean): void
}

/** Private to the command owner. A test can intercept one broker without handing it out. */
const installed = new WeakMap<BrowserProcessBroker, ContinuationHooks>()
const companionCaches = new WeakMap<BrowserProcessBroker, CompanionModuleCache>()

/** Bind `broker`'s per-runtime companion module cache for private hook eviction. */
export function registerCompanionCache(
  broker: BrowserProcessBroker,
  cache: CompanionModuleCache,
): void {
  companionCaches.set(broker, cache)
}

export async function installContinuationHooks(
  runtime: Parameters<typeof commandOwners.get>[0],
  hooks: ContinuationHooks,
) {
  const owner = commandOwners.get(runtime)
  if (!owner) throw new Error("unregistered runtime")
  const { broker } = await owner()
  if (installed.has(broker)) throw new Error("continuation hooks already installed")
  installed.set(broker, hooks)
  return () => {
    if (installed.get(broker) === hooks) installed.delete(broker)
  }
}

export function continuationHooks(broker: BrowserProcessBroker) {
  return installed.get(broker)
}

/** Evict cached compiled continuation companions on `runtime`'s broker (for test coverage). */
export async function evictContinuationCompanions(
  runtime: Parameters<typeof commandOwners.get>[0],
  key?: string,
): Promise<void> {
  const owner = commandOwners.get(runtime)
  if (!owner) throw new Error("unregistered runtime")
  const { broker } = await owner()
  companionCaches.get(broker)?.evict(key)
}

const attempts = new WeakMap<WorkerImage, ContinuationAttempt>()
export function watchFork(image: WorkerImage, attempt: ContinuationAttempt) {
  attempts.set(image, attempt)
}

/** Test-only rendezvous. The guest still parks on its supervised wake sequence and
 * remains killable. Only images with a requested barrier map this additional word. */
export function probeFork(
  hooks: ContinuationHooks,
  reservations: RuntimeReservations,
  image: WorkerImage,
  park: ThreadParkHold,
  events: Parameters<WorkerImage["publish"]>[3],
): ContinuationProbe {
  const {
    reserveSignal,
    failParentRewind,
    companionDeadlineMs,
    capture,
    beforeFinish,
    rewinding,
    rewindCheckpoint,
    afterGrant,
  } = hooks
  if (!capture && !beforeFinish && !rewinding && !rewindCheckpoint && !afterGrant)
    return { reserveSignal, failParentRewind, companionDeadlineMs }
  const gate = reservations.buffer("control", {
    kind: "fixed-buffer",
    length: bytes(Int32Array.BYTES_PER_ELEMENT),
  })
  park.retainControl(reservations.charge("control", gate))
  const word = new Int32Array(gate)
  events.pause = ({ point, id, witness }) => {
    const attempt = attempts.get(image)
    if (witness && attempt?.id === id) {
      hooks.rewindWitness?.(attempt, witness)
      return
    }
    if (witness) return
    const release = () => {
      Atomics.store(word, 0, id)
      park.wake()
    }
    if (attempt?.id !== id) return release()
    void Promise.resolve()
      .then(() => hooks[point]?.(attempt))
      .then(release, (error: Error) => {
        attempt.fail(error)
        release()
      })
  }
  return {
    gate,
    reserveSignal,
    failParentRewind,
    companionDeadlineMs,
    capture: Boolean(capture),
    beforeFinish: Boolean(beforeFinish),
    rewinding: Boolean(rewinding),
    rewindCheckpoint: Boolean(rewindCheckpoint),
    afterGrant: Boolean(afterGrant),
  }
}
