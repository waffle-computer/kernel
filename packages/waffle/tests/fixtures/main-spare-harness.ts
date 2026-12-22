import type { LifetimeArm } from "../../core/lifetime.js"
import { WorkerLifetimeType, type WorkerLifetimeReply } from "../../core/worker-exit-lock.js"
import {
  IMAGE_PRELOAD,
  MAIN_PRELOAD,
  type ImagePreload,
  type MainPreload,
} from "../../browser/worker/preload.js"
import { WorkerMessageType } from "../../browser/worker/message-types.js"
import { QUOTA_EXCEEDED_ERROR } from "../../browser/process-broker/workers/spare-worker.js"
import { FakeLocks } from "../../../../tools/waffle-sim/origin/locks.ts"

import { swapGlobalWorker } from "../helpers/global-worker.js"

const PREVIEW1_WORKER_NAME = "waffle-preview1"
const NOTIFICATION_WORKER_NAME = "waffle-notify"
const DISPLAY_WORKER_NAME = "waffle-display"

export interface TrackedRealWorker {
  readonly worker: Worker
  readonly name: string
  readonly clientId: string
  readonly posted: unknown[]
  readonly isMainSpare: () => boolean
  terminated: boolean
  exited: boolean
  completePhysicalExit(): void
}

/**
 * Wraps real `globalThis.Worker` for end-to-end runtime tests:
 * - Drives real `FakeLocks` physical exit proofs for `MAIN_PRELOAD` spares in Bun.
 * - Counts native slots across `preview1`, `notification`, and `display` Workers.
 * - Can withhold physical exit & slot release of terminated Workers until a later macrotask.
 */
export class RuntimeQuotaHarness {
  readonly locks = new FakeLocks()
  readonly tracked: TrackedRealWorker[] = []
  readonly quotaErrors: string[] = []
  liveCountedSlots = 0
  slotCap = Number.POSITIVE_INFINITY
  holdTerminatedSpares = false
  holdAllTerminated = false
  /** Withholds the exit of the terminated Workers it accepts. */
  holdTerminated: (entry: TrackedRealWorker) => boolean = () => false
  terminateFailure: ((entry: TrackedRealWorker) => Error | undefined) | undefined
  /** Runs before a Worker gets a message, which is lost if the Worker exits here. */
  onPost: ((entry: TrackedRealWorker, message: unknown) => void) | undefined
  private nextClient = 1

  countedWorkers(name?: string): TrackedRealWorker[] {
    return this.tracked.filter((entry) => (name === undefined ? true : entry.name === name))
  }

  spares(): TrackedRealWorker[] {
    return this.tracked.filter((entry) => entry.isMainSpare())
  }

  releaseAllHeldExits(): void {
    for (const entry of this.tracked) {
      if (entry.terminated && !entry.exited) entry.completePhysicalExit()
    }
  }

  /** Ends every interference, so that the page can close. */
  releaseAll(): void {
    this.onPost = undefined
    this.terminateFailure = undefined
    this.slotCap = Number.POSITIVE_INFINITY
    this.holdAllTerminated = false
    this.holdTerminatedSpares = false
    this.holdTerminated = () => false
    this.releaseAllHeldExits()
  }

  allocateClientId(name: string): string {
    return `${name}-${this.nextClient++}`
  }

  install(): () => void {
    return installQuotaWorker(this)
  }
}

function holdAnchorLocks(
  locks: FakeLocks,
  clientId: string,
  anchors: readonly string[],
  exitGate: Promise<void>,
): void {
  for (const anchor of anchors) {
    void locks.as(clientId, () => locks.request(anchor, () => exitGate)).catch(() => {})
  }
}

export function holdLifetimeArm(
  locks: FakeLocks,
  clientId: string,
  arm: LifetimeArm,
  exitGate: Promise<void>,
  isExited: () => boolean,
  onGranted: () => void,
): void {
  queueMicrotask(() => {
    if (isExited()) return
    void locks.as(clientId, () =>
      locks.request(arm.exit, { ifAvailable: true }, (granted) => {
        if (!granted) return
        holdAnchorLocks(locks, clientId, arm.anchors, exitGate)
        onGranted()
        return exitGate
      }),
    )
  })
}

function installQuotaWorker(harness: RuntimeQuotaHarness): () => void {
  const NativeWorker = globalThis.Worker
  return swapGlobalWorker(
    class extends NativeWorker {
      readonly #entry?: TrackedRealWorker
      readonly #exitGate = Promise.withResolvers<void>()
      #arm?: LifetimeArm
      #mainSpare = false

      constructor(url: string | URL, options?: WorkerOptions) {
        const name = options?.name ?? ""
        const counted =
          name === PREVIEW1_WORKER_NAME ||
          name === NOTIFICATION_WORKER_NAME ||
          name === DISPLAY_WORKER_NAME
        if (counted && harness.liveCountedSlots >= harness.slotCap) {
          harness.quotaErrors.push(name)
          throw quotaExceededError(`Worker quota reached for ${name}`)
        }
        super(url, options)
        if (!counted) return
        harness.liveCountedSlots++
        const clientId = harness.allocateClientId(name)
        const entry: TrackedRealWorker = {
          worker: this,
          name,
          clientId,
          posted: [],
          isMainSpare: () => this.#mainSpare,
          terminated: false,
          exited: false,
          completePhysicalExit: () => this.#finishExit(),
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
          if (Array.isArray(transfer)) super.postMessage(message, transfer)
          else super.postMessage(message, transfer)
          return
        }
        entry.posted.push(message)
        harness.onPost?.(entry, message)
        if (isMainPreloadMessage(message)) {
          this.#mainSpare = true
          if (message.lifetime && !this.#arm) {
            this.#arm = message.lifetime
            this.#holdArm(message.lifetime, entry.clientId)
          }
          // Strip Web Locks arm before forwarding to Bun Worker (no navigator.locks in Bun).
          super.postMessage({ type: MAIN_PRELOAD })
          return
        }
        if (Array.isArray(transfer)) super.postMessage(message, transfer)
        else super.postMessage(message, transfer)
      }

      override terminate(): void {
        const entry = this.#entry
        if (!entry) {
          super.terminate()
          return
        }
        const refusal = harness.terminateFailure?.(entry)
        if (refusal) throw refusal
        entry.terminated = true
        const shouldHold =
          harness.holdAllTerminated ||
          harness.holdTerminated(entry) ||
          (harness.holdTerminatedSpares && this.#mainSpare)
        if (shouldHold) return
        this.#finishExit()
      }

      #finishExit(): void {
        const entry = this.#entry
        if (!entry || entry.exited) return
        entry.exited = true
        this.#exitGate.resolve()
        if (this.#arm) harness.locks.exit(entry.clientId)
        harness.liveCountedSlots = Math.max(0, harness.liveCountedSlots - 1)
        super.terminate()
      }

      #holdArm(arm: LifetimeArm, clientId: string): void {
        const entry = this.#entry
        if (!entry) return
        holdLifetimeArm(
          harness.locks,
          clientId,
          arm,
          this.#exitGate.promise,
          () => entry.exited,
          () => {
            queueMicrotask(() => {
              if (entry.exited) return
              const reply: WorkerLifetimeReply = {
                type: WorkerLifetimeType.REPORT,
                name: arm.exit,
                client: clientId,
              }
              this.onmessage?.(new MessageEvent("message", { data: reply }))
            })
          },
        )
      }
    },
  )
}

export interface ControlledWorkerOptions {
  readonly locks: FakeLocks
  readonly clientId: string
  readonly autoIdentify?: boolean
  readonly autoExitOnTerminate?: boolean
  readonly onTerminate?: () => unknown
  readonly onPost?: (message: unknown, transfer?: Transferable[]) => void
}

/**
 * Deterministic test Worker wired directly to `FakeLocks` so `LifetimeAnchors` and
 * `WorkerExitObserver` run their real Web Locks proof protocol under Bun without timing races.
 */
export class ControlledSpareWorker {
  onmessage: ((event: MessageEvent) => void) | null = null
  onerror: ((event: ErrorEvent) => void) | null = null
  readonly posted: unknown[] = []
  readonly closeListeners = new Set<EventListener>()
  terminateCalls = 0
  terminated = false
  exited = false
  lifetimeArm: LifetimeArm | undefined
  readonly locks: FakeLocks
  readonly clientId: string
  private readonly autoIdentify: boolean
  private readonly autoExitOnTerminate: boolean
  private readonly onTerminateCallback: (() => unknown) | undefined
  private readonly onPostCallback:
    | ((message: unknown, transfer?: Transferable[]) => void)
    | undefined
  private readonly exitGate = Promise.withResolvers<void>()
  private heldArm = false
  private onPhysicalExit?: () => void

  constructor(options: ControlledWorkerOptions) {
    this.locks = options.locks
    this.clientId = options.clientId
    this.autoIdentify = options.autoIdentify ?? true
    this.autoExitOnTerminate = options.autoExitOnTerminate ?? false
    this.onTerminateCallback = options.onTerminate
    this.onPostCallback = options.onPost
  }

  asWorker(): Worker {
    return this as unknown as Worker
  }

  setPhysicalExitHook(hook: () => void): void {
    this.onPhysicalExit = hook
  }

  addEventListener(type: string, listener: EventListener): void {
    if (type === "close") this.closeListeners.add(listener)
  }

  removeEventListener(type: string, listener: EventListener): void {
    if (type === "close") this.closeListeners.delete(listener)
  }

  postMessage(message: unknown, transfer?: Transferable[] | StructuredSerializeOptions): void {
    this.posted.push(message)
    this.onPostCallback?.(message, Array.isArray(transfer) ? transfer : undefined)
    if (typeof message !== "object" || message === null) return
    const arm = extractLifetimeArm(message)
    if (arm && !this.heldArm) {
      this.lifetimeArm = arm
      this.holdArm(arm)
    }
    if ("type" in message && message.type === IMAGE_PRELOAD) {
      queueMicrotask(() => {
        if (this.exited) return
        this.deliverMessage({ type: WorkerMessageType.IMAGE_PRELOADED, errno: 0 })
      })
    }
  }

  terminate(): unknown {
    this.terminateCalls++
    const result = this.onTerminateCallback?.()
    this.terminated = true
    if (this.autoExitOnTerminate) {
      if (result instanceof Promise) {
        void result.then(
          () => this.completePhysicalExit(),
          () => {},
        )
      } else {
        this.completePhysicalExit()
      }
    }
    return result
  }

  /** Completes the Worker's physical exit, releasing its Web Locks and slot reservation. */
  completePhysicalExit(): void {
    if (this.exited) return
    this.exited = true
    this.exitGate.resolve()
    this.locks.exit(this.clientId)
    this.onPhysicalExit?.()
    for (const listener of Array.from(this.closeListeners)) {
      listener({ isTrusted: true } as Event)
    }
  }

  /** Emits the lifetime identification report to the current `onmessage` listener. */
  emitLifetimeReport(client: string | undefined = this.clientId): void {
    if (!this.lifetimeArm) throw new Error("No lifetime arm recorded on worker")
    const reply: WorkerLifetimeReply = {
      type: WorkerLifetimeType.REPORT,
      name: this.lifetimeArm.exit,
      ...(client !== undefined ? { client } : {}),
    }
    this.deliverMessage(reply)
  }

  deliverMessage(data: unknown): void {
    this.onmessage?.(new MessageEvent("message", { data }))
  }

  deliverError(message: string, error?: unknown): { readonly prevented: boolean } {
    let prevented = false
    const event = {
      message,
      error,
      preventDefault() {
        prevented = true
      },
    } as unknown as ErrorEvent
    this.onerror?.(event)
    return { prevented }
  }

  private holdArm(arm: LifetimeArm): void {
    this.heldArm = true
    holdLifetimeArm(
      this.locks,
      this.clientId,
      arm,
      this.exitGate.promise,
      () => this.exited,
      () => {
        if (!this.autoIdentify || this.exited) return
        queueMicrotask(() => {
          if (!this.exited) this.emitLifetimeReport(this.clientId)
        })
      },
    )
  }
}

function extractLifetimeArm(message: object): LifetimeArm | undefined {
  if (Array.isArray(message)) {
    const first: unknown = message[0]
    if (typeof first === "object" && first !== null && "lifetime" in first) {
      return (first as { readonly lifetime?: LifetimeArm }).lifetime
    }
    return undefined
  }
  if ("lifetime" in message) {
    return (message as { readonly lifetime?: LifetimeArm }).lifetime
  }
  return undefined
}

export function isPreview1WorkerOptions(options?: WorkerOptions): boolean {
  return options?.name === PREVIEW1_WORKER_NAME
}

export function isMainPreloadMessage(message: unknown): message is MainPreload {
  return (
    typeof message === "object" &&
    message !== null &&
    "type" in message &&
    message.type === MAIN_PRELOAD
  )
}

export function isImagePreloadMessage(message: unknown): message is ImagePreload {
  return (
    typeof message === "object" &&
    message !== null &&
    "type" in message &&
    message.type === IMAGE_PRELOAD
  )
}

export function quotaExceededError(message = "Worker slot quota exceeded"): DOMException {
  return new DOMException(message, QUOTA_EXCEEDED_ERROR)
}

/** Flush several microtask turns so FakeLocks grants and reports settle deterministically. */
export async function flushMicrotasks(turns = 6): Promise<void> {
  for (let index = 0; index < turns; index++) {
    await Promise.resolve()
  }
}

/** Schedule `fn` on a later macrotask (distinct from microtasks). */
export function onLaterMacrotask(fn: () => void, delayMs = 5): void {
  setTimeout(fn, delayMs)
}
