import { afterEach, describe, expect, test } from "bun:test"
import {
  createNotificationBridge,
  createNotificationBridgeWithLocks,
  NOTIFICATION_STATE_BYTES,
} from "../browser/notification-relay.js"
import { createNotificationStateHold } from "../browser/process-broker/exec/in-place.js"
import { TerminalOutputs } from "../browser/process-broker/terminal-outputs.js"
import {
  allocateThreadImageBuffers,
  registerOwnerWithThreadPark,
  ThreadParkManager,
} from "../browser/process-broker/threads/park.js"
import {
  attachTerminalOutput,
  TERMINAL_ORDER_BYTES,
  TERMINAL_OUTPUT_BUFFER_BYTES,
} from "../browser/terminal-output.js"
import {
  WorkerLifetimeType,
  type HoldWorkerLifetime,
  type WorkerLifetimeReply,
} from "../core/worker-exit-lock.js"
import {
  bytes,
  declareSharedMemoryPlatform,
  SharedMemoryLedger,
  type CountedKinds,
  type SharedMemoryDeclaration,
} from "../memory/reservations.js"
import { ChargeState } from "../memory/shared-guest.js"
import { EXEC_COMPLETION_BYTES } from "../proc/exec.js"
import { ProcessTable } from "../proc/table.js"
import { ProcessExitKind } from "../proc/types.js"
import { createRuntime } from "../runtime.js"
import { FakeFinalizer, withIsolatedLedger } from "./fixtures/fake-finalizer.js"
import { FakeLocks, PAGE_CLIENT } from "../../../tools/waffle-sim/origin/locks.ts"
import { compileWat } from "./fixtures/preview1-runtime.js"

const BOUNDED_COUNTS: CountedKinds = {
  fixedBuffer: true,
  sharedMemory: true,
  privateMemory: false,
}
const ENCODER = new TextEncoder()
const DECODER = new TextDecoder()
const SUBPROCESS_TEST_MS = 30_000

const EXIT_ZERO_WASM = await compileWat(
  "sab-control-exit-zero.wat",
  `(module
    (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
    (memory (export "memory") 1 1)
    (func (export "_start") (call $proc_exit (i32.const 0))))`,
)

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) await Promise.resolve()
}

class ControlledNotificationWorker {
  onmessage: ((event: MessageEvent) => void) | null = null
  onerror: ((event: ErrorEvent) => void) | null = null
  terminated = false
  exited = false
  readonly droppedIds: number[] = []
  private readonly closeListeners = new Set<(event: Event) => void>()
  private readonly locks?: FakeLocks
  private readonly clientId: string
  private readonly autoExitOnTerminate: boolean
  private readonly releaseLockOnTerminate: boolean
  private holdLocks: (() => void)[] = []

  constructor(
    options: {
      readonly autoExitOnTerminate?: boolean
      readonly releaseLockOnTerminate?: boolean
      readonly locks?: FakeLocks
      readonly clientId?: string
    } = {},
  ) {
    this.autoExitOnTerminate = options.autoExitOnTerminate ?? true
    this.releaseLockOnTerminate = options.releaseLockOnTerminate ?? true
    this.locks = options.locks
    this.clientId = options.clientId ?? "controlled-notify"
  }

  postMessage(data: unknown): void {
    if (
      typeof data === "object" &&
      data !== null &&
      "type" in data &&
      (data as HoldWorkerLifetime).type === WorkerLifetimeType.HOLD
    ) {
      const { arm } = data as HoldWorkerLifetime
      if (this.locks) {
        const manager = this.locks.manager(this.clientId)
        const ready = Promise.withResolvers<void>()
        const exitHold = Promise.withResolvers<void>()
        this.holdLocks.push(() => exitHold.resolve())
        const holdExit = async (): Promise<void> => {
          for (const anchor of arm.anchors) {
            void manager.request(anchor, () => exitHold.promise).catch(() => {})
          }
          ready.resolve()
          await exitHold.promise
        }
        void manager.request(arm.exit, holdExit)
        void ready.promise.then(() => {
          this.onmessage?.({
            data: {
              type: WorkerLifetimeType.REPORT,
              name: arm.exit,
              client: this.clientId,
            } satisfies WorkerLifetimeReply,
          } as MessageEvent)
        })
      }
      return
    }
    if (typeof data === "object" && data !== null && "drop" in data) {
      const id = (data as { readonly drop: number }).drop
      this.droppedIds.push(id)
      queueMicrotask(() => {
        this.onmessage?.({ data: { id, type: "dropped" } } as MessageEvent)
      })
    }
  }

  addEventListener(type: string, listener: (event: Event) => void): void {
    if (type === "close") this.closeListeners.add(listener)
  }

  removeEventListener(type: string, listener: (event: Event) => void): void {
    if (type === "close") this.closeListeners.delete(listener)
  }

  terminate(): void {
    this.terminated = true
    if (this.autoExitOnTerminate) this.completePhysicalExit()
  }

  completePhysicalExit(): void {
    if (this.exited) return
    this.exited = true
    if (this.releaseLockOnTerminate) {
      for (const release of this.holdLocks.splice(0)) release()
    }
    for (const listener of Array.from(this.closeListeners)) {
      listener({ isTrusted: true } as Event)
    }
  }

  asWorker(): Worker {
    return this as unknown as Worker
  }
}

function countControlHolders(
  ledger: SharedMemoryLedger,
  declaredBytes: number,
  state?: ChargeState,
): number {
  let count = 0
  for (const holder of ledger.snapshot().holders) {
    if (holder.label !== "control" || holder.declaredBytes !== declaredBytes) continue
    if (state !== undefined && holder.state !== state) continue
    count++
  }
  return count
}

async function waitUntilTerminalRingSettled(ledger: SharedMemoryLedger): Promise<void> {
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    if (countControlHolders(ledger, TERMINAL_OUTPUT_BUFFER_BYTES, ChargeState.Live) === 0) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

async function runNotificationReceiptOrder(
  platform: SharedMemoryDeclaration,
  receiptOrder: "early" | "late",
): Promise<void> {
  await withIsolatedLedger(platform, async ({ ledger, fireAllReceipts }) => {
    const relay = new ControlledNotificationWorker({ autoExitOnTerminate: false })
    const runtime = createRuntime({
      filesystem: { storage: "memory" },
      sharedMemory: platform,
      workers: { notification: () => relay.asWorker() },
    })
    try {
      await runtime.filesystem.mkdirp("/bin")
      await runtime.filesystem.writeFile("/bin/ok", EXIT_ZERO_WASM, { mode: 0o755 })
      const child = runtime.spawn("/bin/ok", [])
      const result = await child.result
      expect(result.exit).toMatchObject({ kind: ProcessExitKind.EXITED, code: 0 })
      expect(relay.terminated).toBe(true)
      expect(relay.exited).toBe(false)

      // Wait for the guest Worker's physical exit (`close` event) to settle its private controls
      // (terminal ring moves into the idle slab pool without GC because `processesPrivate()` is true).
      await waitUntilTerminalRingSettled(ledger)
      expect(countControlHolders(ledger, TERMINAL_OUTPUT_BUFFER_BYTES, ChargeState.Live)).toBe(0)
      expect(countControlHolders(ledger, TERMINAL_OUTPUT_BUFFER_BYTES, ChargeState.Idle)).toBe(1)

      if (receiptOrder === "early") {
        // Fire EARLY receipt while custom relay has NOT proven physical exit yet.
        fireAllReceipts()
        await flushMicrotasks()
        expect(countControlHolders(ledger, NOTIFICATION_STATE_BYTES)).toBe(1)

        // Physical exit proof arrives -> charge.undefer() sees receipts === 0 and deletes holder!
        relay.completePhysicalExit()
        await flushMicrotasks()
      } else {
        relay.completePhysicalExit()
        await flushMicrotasks()
        // Exposed notifications.state (12 B) waits for its late finalization receipt!
        expect(countControlHolders(ledger, NOTIFICATION_STATE_BYTES)).toBe(1)

        fireAllReceipts()
        await flushMicrotasks()
      }

      expect(countControlHolders(ledger, NOTIFICATION_STATE_BYTES)).toBe(0)
      expect(ledger.snapshot().debtBytes).toBe(0)
    } finally {
      relay.completePhysicalExit()
      await runtime.dispose()
    }
  })
}

async function runCustomNotificationSettlementTest(): Promise<void> {
  const platform = declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(256 * 1024 * 1024),
    counts: BOUNDED_COUNTS,
  })
  await runNotificationReceiptOrder(platform, "early")
  await runNotificationReceiptOrder(platform, "late")
}

const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup()
})

describe("unified per-image control and terminal output settlement", () => {
  test("blocked output destination with unread stderr and synchronous Worker exit before retire loses zero stderr bytes", () => {
    const finalizer = new FakeFinalizer()
    const platform = declareSharedMemoryPlatform({
      kind: "bounded",
      budgetBytes: bytes(4 * 1024 * 1024),
      counts: BOUNDED_COUNTS,
    })
    const ledger = new SharedMemoryLedger(platform, undefined, finalizer.factory)
    const reservations = ledger.openRuntime(platform)
    const table = new ProcessTable()
    const outputs = new TerminalOutputs(
      { table, reservations, processesPrivate: () => true },
      () => false,
      (error) => {
        throw error
      },
    )
    cleanups.push(() => {
      outputs.clear()
      reservations.dispose()
    })

    let allowDelivery = false
    const stderrChunks: Uint8Array[] = []
    outputs.register(1, (target, data) => {
      if (!allowDelivery) return 0
      if (target === 2) stderrChunks.push(data.slice())
      return data.length
    })

    const tracked = outputs.openTracked(1)
    expect(ledger.snapshot().reservedBytes).toBe(
      TERMINAL_OUTPUT_BUFFER_BYTES + TERMINAL_ORDER_BYTES,
    )

    // Grant credit to writer while destination is blocked, write stderr bytes into the ring.
    const writer = attachTerminalOutput(tracked.reader.connection, {
      checkActive: () => {},
      interrupted: () => false,
      doorbell: () => outputs.service(1),
    })
    writer.writable()
    outputs.service(1)
    const payload = "critical-stderr-before-exit\n"
    const written = writer.tryWrite(2, [ENCODER.encode(payload)])
    expect(written).toBe(payload.length)
    outputs.service(1)
    expect(stderrChunks).toHaveLength(0)
    expect(tracked.reader.pending()).toBeGreaterThan(0)

    // Synchronous WorkerExitObserver fires BEFORE `reader.retire()`: ring AND order word MUST stay
    // reserved because unread stderr bytes are still in the SAB until `retire()` copies them out!
    tracked.settle(true)
    finalizer.fireAll()
    expect(ledger.snapshot().reservedBytes).toBe(
      TERMINAL_OUTPUT_BUFFER_BYTES + TERMINAL_ORDER_BYTES,
    )

    // Now `reader.retire()` copies unread bytes into private Uint8Array and drops the SAB ->
    // ring (65,568 B) releases immediately while budget order word (4 B) stays live because
    // the retired reader still holds pending undelivered bytes in the blocked destination!
    tracked.reader.retire()
    outputs.service(1)
    expect(ledger.snapshot().reservedBytes).toBe(TERMINAL_ORDER_BYTES)

    // Unblock destination and drain: EVERY stderr byte is delivered intact, budget prunes, and
    // order word (4 B) releases to 0!
    allowDelivery = true
    outputs.service(1)
    expect(DECODER.decode(Buffer.concat(stderrChunks))).toBe(payload)
    expect(ledger.snapshot().reservedBytes).toBe(0)
    expect(ledger.snapshot().debtBytes).toBe(0)
  })

  test("TerminalOutputBudget.order (4 B) stays held until BOTH last reader/root retires AND last mapping exits, and cleans up on ENOMEM", () => {
    const finalizer = new FakeFinalizer()
    const platform = declareSharedMemoryPlatform({
      kind: "bounded",
      budgetBytes: bytes(TERMINAL_ORDER_BYTES + TERMINAL_OUTPUT_BUFFER_BYTES - 1),
      counts: BOUNDED_COUNTS,
    })
    const ledger = new SharedMemoryLedger(platform, undefined, finalizer.factory)
    const reservations = ledger.openRuntime(platform)
    const table = new ProcessTable()
    const outputs = new TerminalOutputs(
      { table, reservations, processesPrivate: () => true },
      () => false,
      (error) => {
        throw error
      },
    )
    cleanups.push(() => {
      outputs.clear()
      reservations.dispose()
    })

    // 1. Ring allocation hits ENOMEM after budget created 4 B order word -> order word MUST release!
    expect(() => outputs.openTracked(1)).toThrow()
    expect(outputs.hasBudget(1)).toBe(false)
    expect(ledger.snapshot().reservedBytes).toBe(0)
    expect(ledger.snapshot().debtBytes).toBe(0)

    // 2. With room for 2 readers, verify order word waits for BOTH last reader retire AND last exit.
    const bigPlatform = declareSharedMemoryPlatform({
      kind: "bounded",
      budgetBytes: bytes(4 * 1024 * 1024),
      counts: BOUNDED_COUNTS,
    })
    const bigLedger = new SharedMemoryLedger(bigPlatform, undefined, finalizer.factory)
    const bigRes = bigLedger.openRuntime(bigPlatform)
    const bigOutputs = new TerminalOutputs(
      { table: new ProcessTable(), reservations: bigRes, processesPrivate: () => true },
      () => false,
      (error) => {
        throw error
      },
    )
    cleanups.push(() => {
      bigOutputs.clear()
      bigRes.dispose()
    })

    const w1 = bigOutputs.openTracked(1)
    const w2 = bigOutputs.openTracked(1)
    expect(w1.reader.connection.order).toBe(w2.reader.connection.order)
    expect(bigLedger.snapshot().reservedBytes).toBe(
      2 * TERMINAL_OUTPUT_BUFFER_BYTES + TERMINAL_ORDER_BYTES,
    )

    // Both readers retire and root retires BEFORE workers settle -> order word stays held!
    w1.reader.retire()
    w2.reader.retire()
    bigOutputs.retire(1)
    finalizer.fireAll()
    expect(bigLedger.snapshot().reservedBytes).toBe(
      2 * TERMINAL_OUTPUT_BUFFER_BYTES + TERMINAL_ORDER_BYTES,
    )

    // Worker 1 exits -> w1's ring releases, w2's ring + order stay held.
    w1.settle(true)
    expect(bigLedger.snapshot().reservedBytes).toBe(
      TERMINAL_OUTPUT_BUFFER_BYTES + TERMINAL_ORDER_BYTES,
    )

    // Worker 2 exits -> both w2's ring AND order word release to 0!
    w2.settle(true)
    expect(bigLedger.snapshot().reservedBytes).toBe(0)
    expect(bigLedger.snapshot().debtBytes).toBe(0)
  })

  test("secondary claim (4 B), memory (8 B), and execCompletion (4,108 B) are held through ThreadParkHold until BOTH guest and ProcessOwner settle", () => {
    const finalizer = new FakeFinalizer()
    const platform = declareSharedMemoryPlatform({
      kind: "bounded",
      budgetBytes: bytes(4 * 1024 * 1024),
      counts: BOUNDED_COUNTS,
    })
    const ledger = new SharedMemoryLedger(platform, undefined, finalizer.factory)
    const reservations = ledger.openRuntime(platform)
    const threadParks = new ThreadParkManager(reservations, () => true)
    cleanups.push(() => reservations.dispose())

    // Case A: Guest exits BEFORE ProcessOwner IMAGE_SETTLED -> claim/memory/execCompletion stay reserved!
    {
      const buffers = allocateThreadImageBuffers(threadParks, 42)
      const expectedTotal =
        buffers.threadPark.sab.byteLength +
        BigInt64Array.BYTES_PER_ELEMENT +
        Int32Array.BYTES_PER_ELEMENT +
        EXEC_COMPLETION_BYTES
      expect(ledger.snapshot().reservedBytes).toBe(expectedTotal)

      buffers.threadPark.retainGuest()
      let ownerSettled!: (proven: boolean) => void
      registerOwnerWithThreadPark(buffers.threadPark, (extra) => {
        extra!.onAccepted()
        ownerSettled = extra!.onSettled
        return { key: 1 }
      })

      buffers.threadPark.settleGuest(true)
      finalizer.fireAll()
      // ProcessOwner still maps parkLane + secondary claim!
      expect(ledger.snapshot().reservedBytes).toBe(expectedTotal)

      ownerSettled(true)
      expect(ledger.snapshot().reservedBytes).toBe(0)
      expect(ledger.snapshot().debtBytes).toBe(0)
    }

    // Case B: ProcessOwner IMAGE_SETTLED arrives BEFORE physical secondary Worker exits -> stay reserved!
    {
      const buffers = allocateThreadImageBuffers(threadParks, 43)
      const expectedTotal = ledger.snapshot().reservedBytes
      buffers.threadPark.retainGuest()
      let ownerSettled!: (proven: boolean) => void
      registerOwnerWithThreadPark(buffers.threadPark, (extra) => {
        extra!.onAccepted()
        ownerSettled = extra!.onSettled
        return { key: 2 }
      })

      ownerSettled(true)
      finalizer.fireAll()
      expect(ledger.snapshot().reservedBytes).toBe(expectedTotal)

      buffers.threadPark.settleGuest(true)
      expect(ledger.snapshot().reservedBytes).toBe(0)
      expect(ledger.snapshot().debtBytes).toBe(0)
    }

    // Case C: Unproven ProcessOwner exit -> claim, memory, execCompletion, parkLane become permanent Debt.
    {
      const buffers = allocateThreadImageBuffers(threadParks, 44)
      const expectedTotal = ledger.snapshot().reservedBytes
      buffers.threadPark.retainGuest()
      let ownerSettled!: (proven: boolean) => void
      registerOwnerWithThreadPark(buffers.threadPark, (extra) => {
        extra!.onAccepted()
        ownerSettled = extra!.onSettled
        return { key: 3 }
      })

      buffers.threadPark.settleGuest(true)
      ownerSettled(false)
      finalizer.fireAll()
      expect(ledger.snapshot().debtBytes).toBe(expectedTotal)
    }
  })

  test(
    "runtime configured with ONLY workers.notification exposes notifications.state (12 B) and settles cleanly on both early and late receipts",
    runCustomNotificationSettlementTest,
    SUBPROCESS_TEST_MS,
  )

  test("SharedRelay concurrent bridges drop independently and last-bridge unproven exit retains Debt", async () => {
    const finalizer = new FakeFinalizer()
    const platform = declareSharedMemoryPlatform({
      kind: "bounded",
      budgetBytes: bytes(1024 * 1024),
      counts: BOUNDED_COUNTS,
    })
    const ledger = new SharedMemoryLedger(platform, undefined, finalizer.factory)
    const reservations = ledger.openRuntime(platform)
    cleanups.push(() => reservations.dispose())

    const locks = new FakeLocks()
    const relay = new ControlledNotificationWorker({
      autoExitOnTerminate: false,
      releaseLockOnTerminate: false,
      locks,
      clientId: "shared-relay-unproven",
    })
    const allocate = (length: number) =>
      reservations.buffer("control", { kind: "fixed-buffer", length: bytes(length) })
    const source = () => relay.asWorker()
    const bridge1 = createNotificationBridgeWithLocks(
      source,
      locks as unknown as LockManager,
      allocate,
    )
    const bridge2 = createNotificationBridgeWithLocks(
      source,
      locks as unknown as LockManager,
      allocate,
    )
    await flushMicrotasks()

    const hold1 = createNotificationStateHold(
      reservations.charge("control", bridge1.connection.state.buffer as SharedArrayBuffer),
      bridge1.relayStopped,
    )
    const hold2 = createNotificationStateHold(
      reservations.charge("control", bridge2.connection.state.buffer as SharedArrayBuffer),
      bridge2.relayStopped,
    )

    // Non-last bridge1 drops independently via "dropped" ack without waiting for bridge2 or terminating relay.
    await bridge1.dispose()
    expect(relay.droppedIds).toEqual([1])
    expect(relay.terminated).toBe(false)
    hold1.settleGuest(true)
    finalizer.fireAll()
    await flushMicrotasks()
    expect(ledger.snapshot().reservedBytes).toBe(2 * NOTIFICATION_STATE_BYTES)

    // Last bridge2 terminates relay, but exit lock is withheld -> stays reserved until proof or loss.
    await bridge2.dispose()
    expect(relay.terminated).toBe(true)
    hold2.settleGuest(true)
    finalizer.fireAll()
    await flushMicrotasks()
    expect(ledger.snapshot().reservedBytes).toBe(2 * NOTIFICATION_STATE_BYTES)
    expect(ledger.snapshot().debtBytes).toBe(0)

    // Lose the Web Locks exit proof -> both 12-byte state charges turn into permanent Debt!
    locks.suspend(PAGE_CLIENT)()
    await flushMicrotasks()
    finalizer.fireAll()
    expect(ledger.snapshot().debtBytes).toBe(2 * NOTIFICATION_STATE_BYTES)

    // Also verify createNotificationBridge allocates directly via supplied allocator.
    const relay2 = new ControlledNotificationWorker({ autoExitOnTerminate: true })
    const bridge3 = createNotificationBridge(() => relay2.asWorker(), allocate)
    expect(
      reservations.ownsBuffer("control", bridge3.connection.state.buffer as SharedArrayBuffer),
    ).toBe(true)
    const hold3 = createNotificationStateHold(
      reservations.charge("control", bridge3.connection.state.buffer as SharedArrayBuffer),
      bridge3.relayStopped,
    )
    await bridge3.dispose()
    hold3.settleGuest(true)
    await flushMicrotasks()
    expect(ledger.snapshot().reservedBytes).toBe(2 * NOTIFICATION_STATE_BYTES)
  })
})
