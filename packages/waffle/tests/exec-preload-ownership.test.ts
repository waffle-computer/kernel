import { afterEach, expect, jest, test } from "bun:test"
import { PreloadedImage } from "../browser/process-broker/exec/preloaded-image.js"
import { WorkerImage } from "../browser/process-broker/worker-image.js"
import { ReadyWorkerPool } from "../browser/process-broker/worker-pool.js"
import { WorkerMessageType } from "../browser/worker/message-types.js"
import { initializeBootstrapClaim } from "../core/control/bootstrap-claim.ts"
import { GroupPlan, pages } from "../memory/reservations.js"
import { AliasAdmission } from "../memory/shared-guest-phases.js"
import { PAGE_BYTES } from "../memory/wasm-pages.js"
import { outcomeWord } from "../proc/outcome.js"
import { testReservations } from "./fixtures/shared-memory-platform.js"

const REFUSED = new Error("Worker refused the operation")
const TARGET = "/target"
const MAX_PAGES = 2
const module = new WebAssembly.Module(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0))

/** The factory can fail after installing a listener. Only close() supplies exit evidence. */
class FactoryWorker {
  closeListener?: EventListener
  onmessage: ((event: MessageEvent) => void) | null = null
  #error: EventListener | null = null
  posts = 0
  stops = 0
  refuseClose = false
  refuseHandler = false
  refusePost = false

  addEventListener(type: string, listener: EventListener) {
    if (type !== "close") return
    this.closeListener = listener
    if (this.refuseClose) throw REFUSED
  }

  removeEventListener(type: string, listener: EventListener) {
    if (type === "close" && this.closeListener === listener) this.closeListener = undefined
  }

  set onerror(handler: EventListener | null) {
    this.#error = handler
    if (handler && this.refuseHandler) throw REFUSED
  }

  get onerror() {
    return this.#error
  }

  postMessage() {
    this.posts++
    if (this.refusePost) throw REFUSED
    const data = { type: WorkerMessageType.IMAGE_PRELOADED }
    this.onmessage?.(new MessageEvent("message", { data }))
  }

  terminate() {
    this.stops++
  }

  close() {
    this.closeListener?.({ isTrusted: true } as Event)
  }
}

const cleanup: (() => void)[] = []
afterEach(() => {
  for (const step of cleanup.splice(0).toReversed()) step()
  jest.useRealTimers()
})

function fixture() {
  const reservations = testReservations()
  cleanup.push(() => reservations.dispose())
  const reserved = () => reservations.snapshot().reservedBytes
  const baseline = reserved()
  const worker = new FactoryWorker()
  const pool = new ReadyWorkerPool()
  const factory = () => worker as unknown as Worker
  const ticket = reservations.admit({
    pid: 1,
    executable: TARGET,
    guest: {
      kind: "declared",
      memories: [
        {
          kind: "private",
          origin: "defined",
          initialPages: pages(1),
          maximumPages: pages(MAX_PAGES),
        },
      ],
    },
    group: GroupPlan.NONE,
    controls: false,
    connection: false,
  })
  const charged = baseline + MAX_PAGES * PAGE_BYTES
  expect(reserved()).toBe(charged)
  const start = () => new PreloadedImage(module, ticket, pool.take(factory), console.error)
  return { worker, ticket, pool, factory, start, reserved, baseline, charged }
}

test.each(["close", "handler"])("a refused %s listener leaves the preload abortable", (stage) => {
  jest.useFakeTimers()
  const { worker, ticket, start, reserved, baseline } = fixture()
  worker.refuseClose = stage === "close"
  worker.refuseHandler = stage === "handler"
  expect(start).toThrow(REFUSED)
  expect(ticket.admission).toBe(AliasAdmission.Admitted)
  ticket.abort()
  expect(reserved()).toBe(baseline)
  expect([worker.posts, worker.stops]).toEqual([0, 1])
  expect(worker.closeListener).toBeUndefined()
  expect(worker.onmessage).toBeNull()
  expect(worker.onerror).toBeNull()
  expect(jest.getTimerCount()).toBe(0)
})

test("a throwing preload post keeps the charge past the stop bound until close", async () => {
  const { worker, ticket, start, reserved, baseline, charged } = fixture()
  worker.refusePost = true
  const image = start()
  await expect(image.ready()).rejects.toBe(REFUSED)
  ticket.abort()
  await image.stop()
  expect([worker.posts, worker.stops]).toEqual([1, 1])
  expect(ticket.admission).toBe(AliasAdmission.Launched)
  expect(reserved()).toBe(charged)
  worker.close()
  expect(reserved()).toBe(baseline)
})

test("a failed launch after handover still needs the preloaded Worker's close", async () => {
  const { worker, ticket, pool, factory, start, reserved, baseline, charged } = fixture()
  const preload = start()
  await preload.ready()
  const claim = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
  initializeBootstrapClaim(claim)
  const image = new WorkerImage(
    { pid: 1, parentPid: 0, job: 1, generation: 1, executable: TARGET, at: {} },
    new BigInt64Array(1),
    claim,
    outcomeWord(),
    { recoverReservations() {}, acknowledgeWorkerStopped() {} },
  )
  const refuseLaunch = () => {
    throw REFUSED
  }
  expect(() =>
    image.construct(pool, factory, refuseLaunch, undefined, console.error, preload.handOver()),
  ).toThrow(REFUSED)
  ticket.abort()
  await preload.stop()
  expect(worker.stops).toBe(0)
  await image.terminate(true, undefined, () => {})
  const { observer, settleTicket } = image.detachExitObserver()
  observer.whenExited(settleTicket)
  expect(worker.stops).toBe(1)
  expect(ticket.admission).toBe(AliasAdmission.Launched)
  expect(reserved()).toBe(charged)
  worker.close()
  expect(reserved()).toBe(baseline)
})
