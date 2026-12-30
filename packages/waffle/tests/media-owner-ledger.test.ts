import { describe, expect, test } from "bun:test"
import {
  SharedMemoryAdmissionError,
  SharedMemoryLedger,
  bytes,
  declareSharedMemoryPlatform,
  type ReservationAllocator,
} from "../memory/reservations.js"
import { GrantRevocation, OpenClaim, OpenControl, OpenStatus } from "../browser/display/protocol.js"
import { GPU_COMMAND_HEADER_BYTES } from "../browser/display/generated/graphics-layout.js"
import { GPU_TERMINAL } from "../browser/gpu/protocol.js"
import { RecordRing } from "../browser/gpu/ring.js"
import {
  claimMediaGrant,
  createMediaOwner,
  settleMediaCharges,
  type MediaGrantOptions,
  type OwnedMediaGrant,
  type OwnedMediaSession,
  type OwnedRuntimeMedia,
} from "../browser/media/owner.js"
import {
  MediaCommandOpcode,
  MediaMessageType,
  MediaCodecKind,
  MediaReplyOpcode,
  MEDIA_ERRNO,
  MEDIA_LIMITS,
} from "../browser/media/protocol.js"
import type { MediaSignalHooks } from "../browser/media/guest.js"
import { installMediaServiceWorker } from "../browser/media/service-bootstrap.js"
import { bootstrapWorkerEntry } from "../browser/worker/bootstrap.js"
import {
  GuestMediaDriver,
  createFakeCodecController,
  createInProcessMediaHost,
  flushMicrotasks,
} from "./helpers/media-harness.js"

const counts = { fixedBuffer: true, sharedMemory: true, privateMemory: true }
const bounded = (budget: number) =>
  declareSharedMemoryPlatform({ kind: "bounded", budgetBytes: bytes(budget), counts })

const allocations: ReservationAllocator = {
  buffer(shape) {
    return shape.kind === "fixed-buffer"
      ? new SharedArrayBuffer(shape.length)
      : new SharedArrayBuffer(shape.initial, { maxByteLength: shape.maximum })
  },
  memory(shape) {
    const max = shape.kind === "fixed" ? shape.pages : shape.maximumPages
    return new WebAssembly.Memory({
      initial: shape.kind === "fixed" ? max : 1,
      maximum: max,
      shared: true,
    })
  },
}

function withheldFinalization(budget: number) {
  const platform = bounded(budget)
  const receipts = new Map<object, number[]>()
  let deliver: (id: number) => void = () => {}
  const ledger = new SharedMemoryLedger(platform, allocations, (receive) => {
    deliver = receive
    return {
      register: (target, id) => {
        const list = receipts.get(target)
        receipts.set(target, list ? list.concat(id) : [id])
      },
    }
  })
  const runtime = ledger.openRuntime(platform)
  const collect = (target: object) => {
    for (const id of receipts.get(target) ?? []) deliver(id)
  }
  return { runtime, collect }
}

async function waitForReplies(
  driver: GuestMediaDriver,
  connId: number,
  minCount: number,
  timeoutMs = 2000,
) {
  const deadline = Date.now() + timeoutMs
  const collected: ReturnType<GuestMediaDriver["drainReplies"]>["replies"] = []
  while (collected.length < minCount) {
    for (const r of driver.drainReplies(connId).replies) collected.push(r)
    if (collected.length >= minCount) return collected
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for ${minCount} replies (got ${collected.length})`)
    }
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
  return collected
}

describe("MediaOwner lifecycle, fence teardown, and shared-memory ledger accounting", () => {
  test("lazy Worker spawn (0 Workers on owner/session/grant) and healthy retirement order before fence.close and terminate", async () => {
    const codecs = createFakeCodecController()
    const host = createInProcessMediaHost({ env: codecs.env, bounded: true })
    const { runtime } = withheldFinalization(64 * 1024 * 1024)
    const owner = createMediaOwner(() => {}, {
      reservations: runtime,
      workerFactory: host.workerFactory,
      retireTimeoutMs: 300,
      joinTimeoutMs: 150,
    })

    // Creating sessions and grants spawns ZERO Workers.
    const mediaApi: OwnedRuntimeMedia = owner.media
    const session: OwnedMediaSession = mediaApi.createMediaSession()
    const defaultGrantOpts: MediaGrantOptions = {}
    const grant: OwnedMediaGrant = session.grant()
    void defaultGrantOpts
    expect(mediaApi.workerStarted).toBe(false)
    expect(runtime.snapshot().reservedBytes).toBeGreaterThan(0)

    // First guest open spawns the Worker lazily.
    grant.connection.port.postMessage({ type: "open", id: grant.connection.shared.id })
    await flushMicrotasks(4)
    expect(owner.media.workerStarted).toBe(true)

    // Open a codec and allocate a frame, then pause copyTo so healthy retirement waits for copyTo settlement!
    const driver = new GuestMediaDriver(grant.connection)
    Atomics.store(new Int32Array(grant.connection.shared.control, 0, 16), OpenControl.claim, 2)
    driver.sendCommand(1, MediaCommandOpcode.CODEC_OPEN, {
      kind: MediaCodecKind.VIDEO_DECODER,
      config: { codec: "avc1.42001F", codedWidth: 16, codedHeight: 16 },
    })
    await flushMicrotasks(4)
    const codecId = Number(driver.drainReplies(1).replies[0]!.meta.codecId)

    codecs.deferCopyTo = true
    driver.sendCommand(
      1,
      MediaCommandOpcode.SUBMIT_CHUNK,
      { codecId, chunkType: "key", timestamp: 0 },
      new Uint8Array([1, 2]),
    )
    host.service()!.pumpOnce()
    await flushMicrotasks(2)
    const frameReply = driver.drainReplies(1).replies.find((r) => r.meta.outputId !== undefined)!
    driver.sendCommand(1, MediaCommandOpcode.READ_FRAME, {
      codecId,
      outputId: frameReply.meta.outputId,
    })
    host.service()!.pumpOnce()
    await flushMicrotasks(2)
    expect(codecs.pendingCopies.length).toBe(1)

    // Revoke grant: grant.retired() must wait until inFlightNativeCopies === 0 (NOT guest exit!).
    let retiredResolved = false
    grant.dispose()
    void grant.retired().then(() => {
      retiredResolved = true
    })
    await flushMicrotasks(4)
    expect(retiredResolved).toBe(false)

    // Settle copyTo -> frame closes, grant.retired() resolves with serviceProven() === true!
    codecs.pendingCopies[0]!.resolve()
    await grant.retired()
    expect(retiredResolved).toBe(true)
    expect(grant.serviceProven()).toBe(true)

    // Healthy owner.dispose(): DISPOSED ack strictly before worker:terminate!
    await owner.dispose()
    expect(owner.retained()).toBe(false)
    expect(host.terminatedCount()).toBe(1)
    const disposedIdx = host.events.lastIndexOf("from-worker:disposed")
    const terminateIdx = host.events.lastIndexOf("worker:terminate")
    expect(disposedIdx).toBeGreaterThan(-1)
    expect(terminateIdx).toBeGreaterThan(disposedIdx)

    // Proven private guest exit refunds 100% of reservedBytes with 0 B debt!
    grant.settleGuestStop({ guestProven: true, everPosted: true, exposed: false })
    expect(runtime.snapshot().reservedBytes).toBe(0)
    expect(runtime.snapshot().debtBytes).toBe(0)
    expect(codecs.closedFrames).toBe(codecs.allocatedFrames)
    expect(codecs.closedCodecs).toBe(codecs.allocatedCodecs)
  })

  test("forced lost active reader with two connections sharing a crashed Worker bounds join, wakes both, marks all charges unproven, and terminates without hanging", async () => {
    const codecs = createFakeCodecController()
    const host = createInProcessMediaHost({ env: codecs.env, bounded: true })
    const { runtime } = withheldFinalization(64 * 1024 * 1024)
    const owner = createMediaOwner(() => {}, {
      reservations: runtime,
      workerFactory: host.workerFactory,
      retireTimeoutMs: 120,
      joinTimeoutMs: 50,
    })

    const grant1 = owner.media.grant()
    const grant2 = owner.media.grant()
    const totalReserved = runtime.snapshot().reservedBytes
    expect(totalReserved).toBeGreaterThan(0)

    grant1.connection.port.postMessage({ type: "open", id: 1 })
    grant2.connection.port.postMessage({ type: "open", id: 1 })
    await flushMicrotasks(4)

    // Crash Worker while holding reader fence at +1 (so fence.close() parks at -2 forever!).
    host.simulateCrashHoldingReader()

    // Both grants retire promptly after bounded join timeout (never hanging!).
    await Promise.all([grant1.retired(), grant2.retired()])
    expect(grant1.serviceProven()).toBe(false)
    expect(grant2.serviceProven()).toBe(false)
    expect(owner.retained()).toBe(true)
    expect(host.terminatedCount()).toBe(1)

    // Terminal service state published to BOTH connections.
    for (const g of [grant1, grant2]) {
      expect(
        Atomics.load(new Int32Array(g.connection.revocation, 0, 16), GrantRevocation.flag),
      ).toBe(GrantRevocation.revoked)
      const ring = new RecordRing(g.connection.shared.commands, GPU_COMMAND_HEADER_BYTES)
      expect(ring.terminal()?.reason).toBe(GPU_TERMINAL.service)
    }

    // All affected charges across BOTH connections plus the 64 B reader fence became permanent unproven debt!
    expect(runtime.snapshot().debtBytes).toBe(totalReserved + 64)
    await owner.dispose().catch(() => {})
    expect(runtime.snapshot().debtBytes).toBe(totalReserved + 64)
  })

  test("P1 #1: disposing a posted grant during forced join never refunds charges to zero", async () => {
    const codecs = createFakeCodecController()
    const host = createInProcessMediaHost({ env: codecs.env, bounded: true })
    const { runtime } = withheldFinalization(64 * 1024 * 1024)
    const owner = createMediaOwner(() => {}, {
      reservations: runtime,
      workerFactory: host.workerFactory,
      retireTimeoutMs: 120,
      joinTimeoutMs: 60,
    })

    const grant = owner.media.grant()
    const reservedBytes = runtime.snapshot().reservedBytes
    expect(reservedBytes).toBe(6_619_456)

    grant.connection.port.postMessage({ type: "open", id: 1 })
    await flushMicrotasks(4)

    // Crash Worker while holding active reader, then IMMEDIATELY dispose the posted grant during bounded join!
    host.simulateCrashHoldingReader()
    grant.dispose()
    await grant.retired()

    // Even if guest stop proves clean, serviceProven() MUST be false and all grant + fence bytes stay unproven debt!
    expect(grant.serviceProven()).toBe(false)
    grant.settleGuestStop({ guestProven: true, everPosted: true, exposed: false })
    expect(runtime.snapshot().debtBytes).toBe(6_619_456 + 64)
    expect(runtime.snapshot().reservedBytes).toBe(6_619_456 + 64)
    await owner.dispose().catch(() => {})
  })

  test("P1 #8: real installMediaServiceWorker receives bounded flag through BOOTSTRAP and enforces 4-surface cap", async () => {
    const codecs = createFakeCodecController()
    const { runtime } = withheldFinalization(64 * 1024 * 1024)
    let workerInstance: {
      onmessage: ((event: { readonly data: unknown }) => void) | null
      onerror: ((event: unknown) => void) | null
      postMessage: (msg: unknown) => void
      terminate: () => void
    }
    const owner = createMediaOwner(() => {}, {
      reservations: runtime,
      workerFactory: () => {
        const fakeScope = {
          onmessage: null as ((event: MessageEvent) => void) | null,
          postMessage(reply: unknown) {
            queueMicrotask(() => workerInstance.onmessage?.({ data: reply }))
          },
        }
        const pending: unknown[] = []
        let ready = false
        void installMediaServiceWorker(fakeScope, async () => {
          const mod = await import("../browser/media/service.js")
          return {
            ...mod,
            MediaService: class extends mod.MediaService {
              constructor(
                send: ConstructorParameters<typeof mod.MediaService>[0],
                opts: ConstructorParameters<typeof mod.MediaService>[1],
              ) {
                super(send, { ...opts, env: codecs.env })
              }
            },
          }
        }).then(() => {
          ready = true
          for (const msg of pending.splice(0)) {
            fakeScope.onmessage?.({ data: msg } as MessageEvent)
          }
        })
        workerInstance = {
          onmessage: null,
          onerror: null,
          postMessage(msg: unknown) {
            if (!ready) {
              pending.push(msg)
              return
            }
            queueMicrotask(() => fakeScope.onmessage?.({ data: msg } as MessageEvent))
          },
          terminate() {},
        }
        return workerInstance
      },
      retireTimeoutMs: 250,
      joinTimeoutMs: 120,
    })

    const grant = owner.media.grant({
      allowSmallTestArena: true,
      uploadArenaBytes: 65536,
      downloadArenaBytes: 65536,
    })
    try {
      grant.connection.port.postMessage({ type: "open", id: 1 })
      await flushMicrotasks(8)
      const control = new Int32Array(grant.connection.shared.control, 0, 16)
      expect(Atomics.load(control, OpenControl.status)).toBe(OpenStatus.open)
      Atomics.store(control, OpenControl.claim, OpenClaim.open)

      const driver = new GuestMediaDriver(grant.connection)
      driver.sendCommand(1, MediaCommandOpcode.CODEC_OPEN, {
        kind: MediaCodecKind.VIDEO_DECODER,
        config: { codec: "avc1.42001F", codedWidth: 16, codedHeight: 16 },
      })
      const opened = await waitForReplies(driver, 1, 1)
      expect(opened[0]!.opcode).toBe(MediaReplyOpcode.OPEN_CODEC)
      const dec = codecs.decoders[0]!

      // The Worker entry passes `bounded` on: four held frames already refuse the next input.
      for (let i = 0; i < MEDIA_LIMITS.maxHeldOutputsBounded; i++) {
        dec.emitOutput(codecs.makeFrame({ timestamp: i }))
      }
      driver.sendCommand(
        1,
        MediaCommandOpcode.SUBMIT_CHUNK,
        { codecId: Number(opened[0]!.meta.codecId), chunkType: "key", timestamp: 9 },
        new Uint8Array([1]),
      )
      const replies = await waitForReplies(driver, 1, MEDIA_LIMITS.maxHeldOutputsBounded + 1)
      const frames = replies.filter((r) => r.opcode === MediaReplyOpcode.OUTPUT_VIDEO_FRAME)
      const ack = replies.find((r) => r.opcode === MediaReplyOpcode.SUBMIT_ACK)
      expect(frames.length).toBe(MEDIA_LIMITS.maxHeldOutputsBounded)
      expect(ack?.status).toBe(MEDIA_ERRNO.again)
    } finally {
      await owner.dispose()
    }
  })

  test("P1 #9: Worker construction throw and split-module import rejection wake open() cleanly without hanging", async () => {
    // 1. Worker construction throws synchronously.
    const throwingOwner = createMediaOwner(() => {}, {
      workerFactory: () => {
        throw new Error("Worker unavailable")
      },
    })
    const grantA = throwingOwner.media.grant({
      allowSmallTestArena: true,
      uploadArenaBytes: 65536,
      downloadArenaBytes: 65536,
    })
    const controlA = new Int32Array(grantA.connection.shared.control, 0, 16)
    grantA.connection.port.postMessage({ type: "open", id: 1 })
    await flushMicrotasks(4)
    expect(Atomics.load(controlA, OpenControl.status)).toBe(MEDIA_ERRNO.pipe)
    await throwingOwner.dispose()

    const rejectSplitLoad = (): Promise<never> =>
      Promise.reject(new Error("Split chunk load failed"))
    // 2. Split-module dynamic import fails inside bootstrapWorkerEntry -> triggers worker.onerror -> wakes open().
    const failingOwner = createMediaOwner(() => {}, {
      workerFactory: () => {
        const w = {
          onmessage: null as ((event: { readonly data: unknown }) => void) | null,
          onerror: null as ((event: unknown) => void) | null,
          postMessage(msg: unknown) {
            fakeScope.onmessage?.({ data: msg } as MessageEvent)
          },
          terminate() {},
        }
        const fakeScope = {
          onmessage: null as ((event: MessageEvent) => void) | null,
          postMessage(reply: unknown) {
            w.onmessage?.({ data: reply })
          },
        }
        bootstrapWorkerEntry(
          fakeScope,
          () => installMediaServiceWorker(fakeScope, rejectSplitLoad),
          (error) => {
            w.onerror?.(error)
          },
        )
        return w
      },
      retireTimeoutMs: 120,
      joinTimeoutMs: 50,
    })
    const grantB = failingOwner.media.grant({
      allowSmallTestArena: true,
      uploadArenaBytes: 65536,
      downloadArenaBytes: 65536,
    })
    const controlB = new Int32Array(grantB.connection.shared.control, 0, 16)
    grantB.connection.port.postMessage({ type: "open", id: 1 })
    await flushMicrotasks(8)
    expect(Atomics.load(controlB, OpenControl.status)).toBe(MEDIA_ERRNO.pipe)
    await failingOwner.dispose().catch(() => {})
  })

  test("P2 #12: CANCEL_OPEN holds claim until Worker resets status to pending and replies CLOSED", async () => {
    const codecs = createFakeCodecController()
    let releaseWorkerCancel: (() => void) | undefined
    const host = createInProcessMediaHost({ env: codecs.env, bounded: true })
    const owner = createMediaOwner(() => {}, {
      workerFactory: () => {
        const inner = host.workerFactory()
        return {
          get onmessage() {
            return inner.onmessage
          },
          set onmessage(fn) {
            inner.onmessage = fn
          },
          get onerror() {
            return inner.onerror
          },
          set onerror(fn) {
            inner.onerror = fn
          },
          postMessage(msg) {
            if (msg.type === "cancel-open") {
              releaseWorkerCancel = () => inner.postMessage(msg)
              return
            }
            inner.postMessage(msg)
          },
          terminate: () => inner.terminate(),
        }
      },
    })
    const grant = owner.media.grant({
      allowSmallTestArena: true,
      uploadArenaBytes: 65536,
      downloadArenaBytes: 65536,
    })
    try {
      const control = new Int32Array(grant.connection.shared.control, 0, 16)
      Atomics.store(control, OpenControl.claim, grant.connection.claimToken)
      grant.connection.port.postMessage({ type: "open", id: 1 })
      await flushMicrotasks(4)
      expect(Atomics.load(control, OpenControl.status)).toBe(OpenStatus.open)

      // Post CANCEL_OPEN while Worker hasn't processed it yet: claim MUST stay opening!
      grant.connection.port.postMessage({ type: "cancel-open", id: 1 })
      await flushMicrotasks(4)
      expect(Atomics.load(control, OpenControl.claim)).toBe(grant.connection.claimToken)
      expect(releaseWorkerCancel).toBeDefined()

      // Deliver CANCEL_OPEN to Worker -> status resets to pending AND claim resets to unopened!
      releaseWorkerCancel!()
      await flushMicrotasks(6)
      expect(Atomics.load(control, OpenControl.status)).toBe(OpenStatus.pending)
      expect(Atomics.load(control, OpenControl.claim)).toBe(OpenClaim.unopened)
    } finally {
      await owner.dispose()
    }
  })

  test("R2 P1 #1: delayed CLOSED cancellation ack arriving after grant.dispose() keeps grant attached for RETIRED without hurting live sibling", async () => {
    const codecs = createFakeCodecController()
    const host = createInProcessMediaHost({ env: codecs.env, bounded: true })
    let releaseDelayedClosed: (() => void) | undefined
    let releaseDelayedRevoke: (() => void) | undefined
    const owner = createMediaOwner(() => {}, {
      workerFactory: () => {
        const inner = host.workerFactory()
        let ownerOnMessage: ((event: { readonly data: unknown }) => void) | null = null
        return {
          get onmessage() {
            return ownerOnMessage
          },
          set onmessage(fn) {
            ownerOnMessage = fn
            inner.onmessage = (event) => {
              const reply = event.data as { readonly type?: string; readonly grant?: number }
              if (reply.type === "closed" && reply.grant === 1 && !releaseDelayedClosed) {
                releaseDelayedClosed = () => ownerOnMessage?.(event)
                return
              }
              ownerOnMessage?.(event)
            }
          },
          get onerror() {
            return inner.onerror
          },
          set onerror(fn) {
            inner.onerror = fn
          },
          postMessage(msg) {
            if (msg.type === "revoke" && msg.grant === 1) {
              releaseDelayedRevoke = () => inner.postMessage(msg)
              return
            }
            inner.postMessage(msg)
          },
          terminate: () => inner.terminate(),
        }
      },
      retireTimeoutMs: 500,
      joinTimeoutMs: 120,
    })

    const grantA = owner.media.grant({
      allowSmallTestArena: true,
      uploadArenaBytes: 65536,
      downloadArenaBytes: 65536,
    })
    const grantB = owner.media.grant({
      allowSmallTestArena: true,
      uploadArenaBytes: 65536,
      downloadArenaBytes: 65536,
    })
    try {
      // Open both grants on the shared Worker.
      grantA.connection.port.postMessage({ type: "open", id: 1 })
      grantB.connection.port.postMessage({ type: "open", id: 1 })
      await flushMicrotasks(6)
      Atomics.store(
        new Int32Array(grantB.connection.shared.control, 0, 16),
        OpenControl.claim,
        OpenClaim.open,
      )

      // Interrupt grantA's open -> CANCEL_OPEN processed by Worker, CLOSED ack held in flight.
      grantA.connection.port.postMessage({ type: "cancel-open", id: 1 })
      await flushMicrotasks(6)
      expect(releaseDelayedClosed).toBeDefined()

      // Dispose grantA BEFORE delayed CLOSED arrives, then deliver CLOSED BEFORE RETIRED!
      grantA.dispose()
      await flushMicrotasks(2)
      expect(releaseDelayedRevoke).toBeDefined()
      releaseDelayedClosed!()
      await flushMicrotasks(2)
      releaseDelayedRevoke!()
      await grantA.retired()
      expect(grantA.serviceProven()).toBe(true)
      expect(host.terminatedCount()).toBe(0)

      // Sibling grantB remains completely usable on the same healthy shared Worker!
      const driverB = new GuestMediaDriver(grantB.connection)
      driverB.sendCommand(1, MediaCommandOpcode.CODEC_OPEN, {
        kind: MediaCodecKind.VIDEO_DECODER,
        config: { codec: "avc1.42001F", codedWidth: 16, codedHeight: 16 },
      })
      const sibOpened = await waitForReplies(driverB, 1, 1)
      expect(sibOpened[0]!.opcode).toBe(MediaReplyOpcode.OPEN_CODEC)
      expect(sibOpened[0]!.status).toBe(0)
    } finally {
      await owner.dispose()
    }
    expect(host.terminatedCount()).toBe(1)
  })

  test("R2 P1 #2: reader-fence allocation failure fails open() cleanly with -ENOMEM and constructs zero Workers", async () => {
    const exactGrantBytes = 6_619_456
    const { runtime } = withheldFinalization(exactGrantBytes)
    let constructedWorkers = 0
    const owner = createMediaOwner(() => {}, {
      reservations: runtime,
      workerFactory: () => {
        constructedWorkers++
        throw new Error("Worker should never be constructed when reader fence allocation fails")
      },
    })

    // Exact budget holds 1 default grant, leaving 0 bytes for the 64-byte ServiceReaderFence!
    const grant = owner.media.grant()
    expect(runtime.snapshot().reservedBytes).toBe(exactGrantBytes)
    expect(runtime.snapshot().availableBytes).toBe(0)

    const control = new Int32Array(grant.connection.shared.control, 0, 16)
    grant.connection.port.postMessage({ type: "open", id: 1 })
    await flushMicrotasks(4)

    expect(Atomics.load(control, OpenControl.status)).toBe(MEDIA_ERRNO.nomem)
    expect(owner.media.workerStarted).toBe(false)
    expect(constructedWorkers).toBe(0)
    await owner.dispose()
  })

  test("ledger handles partial ENOMEM rollback, never-posted rollback, failed secondary after sibling post, and exposed charge GC before & after positive proofs", async () => {
    // 1. Partial ENOMEM rollback leaves 0 B reserved.
    const { runtime: tightRuntime } = withheldFinalization(3 * 1024 * 1024)
    const tightOwner = createMediaOwner(() => {}, { reservations: tightRuntime })
    expect(() => tightOwner.media.grant()).toThrow(SharedMemoryAdmissionError)
    expect(tightRuntime.snapshot().reservedBytes).toBe(0)
    expect(tightRuntime.snapshot().debtBytes).toBe(0)
    await tightOwner.dispose()

    // 2. Never-posted rollback (!everPosted) returns 100% immediately; sibling post keeps backing charged!
    const { runtime, collect } = withheldFinalization(64 * 1024 * 1024)
    const owner = createMediaOwner(() => {}, { reservations: runtime })

    const neverPostedGrant = owner.media.grant({
      allowSmallTestArena: true,
      uploadArenaBytes: 65536,
      downloadArenaBytes: 65536,
    })
    neverPostedGrant.dispose()
    await neverPostedGrant.retired()
    neverPostedGrant.settleGuestStop({ guestProven: false, everPosted: false, exposed: false })
    expect(runtime.snapshot().reservedBytes).toBe(0)

    // Failed secondary launch (UNPOSTED) after sibling already received backing (everPosted: true)
    // MUST NOT roll back charges while sibling is still live; only after positive proof or unproven.
    const siblingGrant = owner.media.grant({
      allowSmallTestArena: true,
      uploadArenaBytes: 65536,
      downloadArenaBytes: 65536,
    })
    const siblingBytes = runtime.snapshot().reservedBytes
    expect(siblingBytes).toBeGreaterThan(0)
    // Calling settleMediaCharges with guestProven: false, everPosted: true keeps charges as debt!
    settleMediaCharges(siblingGrant.charges, {
      serviceProven: true,
      guestProven: false,
      everPosted: true,
      exposed: false,
    })
    expect(runtime.snapshot().debtBytes).toBe(siblingBytes)
    siblingGrant.dispose()
    await siblingGrant.retired()

    // 3. Exposed charges: GC collection BEFORE positive proof retires immediately upon undefer()!
    const { runtime: expRuntime, collect: expCollect } = withheldFinalization(64 * 1024 * 1024)
    const expOwner = createMediaOwner(() => {}, { reservations: expRuntime })
    const expBefore = expOwner.media.grant({
      allowSmallTestArena: true,
      uploadArenaBytes: 65536,
      downloadArenaBytes: 65536,
      exposed: true,
    })
    const sabsBefore = [
      expBefore.connection.revocation,
      expBefore.connection.shared.control,
      expBefore.connection.shared.readerControl,
      expBefore.connection.shared.commands,
      expBefore.connection.shared.replies,
      expBefore.connection.shared.uploadArena,
      expBefore.connection.shared.downloadArena,
    ]
    for (const sab of sabsBefore) expCollect(sab)
    // Still deferred before proof!
    expect(expRuntime.snapshot().reservedBytes).toBeGreaterThan(0)
    expBefore.dispose()
    await expBefore.retired()
    expBefore.settleGuestStop({ guestProven: true, everPosted: true, exposed: true })
    // undefer() ended deferral -> already-collected exposed charges retired cleanly to 0 B!
    expect(expRuntime.snapshot().reservedBytes).toBe(0)
    expect(expRuntime.snapshot().debtBytes).toBe(0)

    // 4. Exposed charges: GC collection AFTER positive proof stays charged until collected, then retires to 0 B!
    const expAfter = expOwner.media.grant({
      allowSmallTestArena: true,
      uploadArenaBytes: 65536,
      downloadArenaBytes: 65536,
      exposed: true,
    })
    const sabsAfter = [
      expAfter.connection.revocation,
      expAfter.connection.shared.control,
      expAfter.connection.shared.readerControl,
      expAfter.connection.shared.commands,
      expAfter.connection.shared.replies,
      expAfter.connection.shared.uploadArena,
      expAfter.connection.shared.downloadArena,
    ]
    expAfter.dispose()
    await expAfter.retired()
    expAfter.settleGuestStop({ guestProven: true, everPosted: true, exposed: true })
    expect(expRuntime.snapshot().reservedBytes).toBeGreaterThan(0)
    for (const sab of sabsAfter) expCollect(sab)
    expect(expRuntime.snapshot().reservedBytes).toBe(0)
    expect(expRuntime.snapshot().debtBytes).toBe(0)

    await owner.dispose()
    await expOwner.dispose()
    void collect
  })
})

async function waitForMedia(predicate: () => boolean) {
  const deadline = performance.now() + 10_000
  while (!predicate()) {
    if (performance.now() > deadline) throw new Error("Media thread transition did not settle")
    await flushMicrotasks(1)
  }
}

function threadedGrant() {
  const { runtime, collect } = withheldFinalization(64 * 1024 * 1024)
  const host = createInProcessMediaHost({ env: createFakeCodecController().env })
  const owner = createMediaOwner(() => {}, {
    reservations: runtime,
    workerFactory: host.workerFactory,
  })
  const handle = owner.publicMedia.grant()
  const grant = claimMediaGrant(handle)
  const { shared } = grant.connection
  const control = new Int32Array(shared.control)
  const claim = () => Atomics.load(control, OpenControl.claim)
  const status = () => Atomics.load(control, OpenControl.status)
  return { owner, handle, grant, control, claim, status, host, runtime, collect, id: shared.id }
}

test("a secondary media Worker can open and detach while the first thread keeps using the grant", async () => {
  const { owner, handle, grant, runtime, host, id } = threadedGrant()
  const worker = new Worker(new URL("./fixtures/media/open-thread.ts", import.meta.url))
  const first = grant.attachThread()
  const second = grant.attachThread()
  const driver = new GuestMediaDriver(grant.connection)
  const opened = Promise.withResolvers<unknown>()
  const timeout = setTimeout(() => opened.reject(new Error("Media open did not settle")), 10_000)
  try {
    expect(new Set(Object.keys(handle))).toEqual(new Set(["id", "dispose", "retired"]))
    expect(first.port).toBe(grant.connection.port)
    expect(second.port).not.toBe(first.port)
    grant.attachThread().closeUnposted()
    expect(runtime.snapshot().reservedBytes).toBe(6_619_456)
    expect(owner.media.workerStarted).toBe(false)
    worker.onmessage = (event) => opened.resolve(event.data)
    worker.onerror = opened.reject
    worker.postMessage({ ...grant.connection, port: second.port, claimToken: second.claimToken }, [
      second.port,
    ])
    expect(await opened.promise).toEqual({ status: 0, connId: id })
    second.revoke()
    second.revoke()
    expect(driver.open().status).toBe(MEDIA_ERRNO.mfile)
    expect(
      driver.sendCommand(id, MediaCommandOpcode.CODEC_OPEN, {
        kind: MediaCodecKind.VIDEO_DECODER,
        config: { codec: "avc1.42001F", codedWidth: 16, codedHeight: 16 },
      }).status,
    ).toBe(0)
    expect((await waitForReplies(driver, id, 1))[0]!.status).toBe(0)
    expect(host.events.filter((event) => event === "to-worker:open")).toHaveLength(1)
    expect(host.events).not.toContain("to-worker:cancel-open")
    expect(driver.close(id)).toBe(0)
    driver.guest.detach()
    first.revoke()
    await waitForMedia(() => host.events.includes("from-worker:closed"))
    expect(host.events.filter((event) => event === "to-worker:close")).toHaveLength(1)
  } finally {
    clearTimeout(timeout)
    await worker.terminate()
    driver.guest.detach()
    await owner.dispose()
  }
  expect(grant.serviceProven()).toBe(true)
  expect(grant.charges.every((charge) => charge.deferred)).toBe(true)
  grant.settleGuestStop({ everPosted: true, guestProven: true, exposed: false })
  expect(runtime.snapshot().reservedBytes).toBe(0)
  expect(runtime.snapshot().debtBytes).toBe(0)
})

test("exit between claiming media and posting OPEN releases only the dead thread's claim", async () => {
  const { owner, grant, control, claim, host } = threadedGrant()
  const first = grant.attachThread()
  const bystander = grant.attachThread()
  try {
    Atomics.store(control, OpenControl.claim, first.claimToken)
    bystander.revoke()
    expect(claim()).toBe(first.claimToken)
    first.revoke()
    expect(claim()).toBe(OpenClaim.unopened)
    expect(host.events).toHaveLength(0)
  } finally {
    first.port.close()
    bystander.port.close()
    await owner.dispose()
    grant.settleGuestStop({ everPosted: true, guestProven: true, exposed: false })
  }
})

test("only the opening port can cancel, including detach before and after OPEN delivery", async () => {
  const { owner, grant, control, claim, status, host, id } = threadedGrant()
  const first = grant.attachThread()
  const second = grant.attachThread()
  const interrupted = new GuestMediaDriver(grant.connection, { interruptPending: () => true })
  const survivor = grant.attachThread()
  try {
    expect(interrupted.open().status).toBe(MEDIA_ERRNO.intr)
    interrupted.guest.detach()
    first.revoke()
    await waitForMedia(() => claim() === OpenClaim.unopened)
    expect(owner.media.workerStarted).toBe(false)

    const bystander = grant.attachThread()
    Atomics.store(control, OpenControl.claim, second.claimToken)
    second.port.postMessage({ type: MediaMessageType.OPEN, id })
    bystander.revoke()
    bystander.port.close()
    await waitForMedia(() => status() === OpenStatus.open)
    expect(claim()).toBe(second.claimToken)
    const reader = new GuestMediaDriver({
      ...grant.connection,
      port: survivor.port,
      claimToken: survivor.claimToken,
    })
    expect(reader.close(id)).toBe(MEDIA_ERRNO.badf)
    const exiting = grant.attachThread()
    exiting.port.close()
    exiting.revoke()
    survivor.port.postMessage({ type: MediaMessageType.CANCEL_OPEN, id })
    survivor.port.postMessage({ type: MediaMessageType.OPEN, id })
    await flushMicrotasks()
    expect(host.events).not.toContain("to-worker:cancel-open")
    expect(host.events.filter((event) => event === "to-worker:open")).toHaveLength(1)

    second.port.postMessage({ type: MediaMessageType.CANCEL_OPEN, id })
    second.revoke()
    await waitForMedia(() => claim() === OpenClaim.unopened)
    expect(status()).toBe(OpenStatus.pending)
    expect(host.events.filter((event) => event === "to-worker:cancel-open")).toHaveLength(1)
    Atomics.store(control, OpenControl.claim, survivor.claimToken)
    survivor.port.postMessage({ type: MediaMessageType.OPEN, id })
    await waitForMedia(() => status() === OpenStatus.open)
    Atomics.store(control, OpenControl.claim, OpenClaim.open)
    grant.dispose()
    const late = grant.attachThread()
    const driver = new GuestMediaDriver({
      ...grant.connection,
      port: late.port,
      claimToken: late.claimToken,
    })
    expect(driver.open().status).toBe(MEDIA_ERRNO.pipe)
    late.closeUnposted()
    await grant.retired()
    expect(grant.serviceProven()).toBe(true)
  } finally {
    first.port.close()
    second.port.close()
    survivor.port.close()
    await owner.dispose()
    grant.settleGuestStop({ everPosted: true, guestProven: true, exposed: false })
  }
})

test("a thread waits only for its own cancelled open", async () => {
  const { owner, grant, claim, host } = threadedGrant()
  const first = grant.attachThread()
  const second = grant.attachThread()
  const connect = (
    { port, claimToken }: typeof first,
    hooks: MediaSignalHooks,
    live?: () => void,
  ) => new GuestMediaDriver({ ...grant.connection, port, claimToken }, hooks, live)
  const sent = (type: string) => host.events.filter((event) => event === `to-worker:${type}`).length
  let interrupted = true
  let waiting = () => {}
  let stopped = false
  const interruptPending = () => {
    waiting()
    return interrupted
  }
  const opener = connect(first, { interruptPending }, () => {
    if (stopped) throw new Error("stopped")
  })
  const sibling = connect(second, {})
  try {
    expect(opener.open().status).toBe(MEDIA_ERRNO.intr)
    // The page cannot run between these calls, so the cancellation stays pending.
    expect(opener.open().status).toBe(MEDIA_ERRNO.intr)
    expect(sibling.open().status).toBe(MEDIA_ERRNO.mfile)
    interrupted = false
    waiting = () => {
      stopped = true
    }
    expect(() => opener.open()).toThrow("stopped")
    stopped = false
    waiting = () => {}
    await waitForMedia(() => claim() === OpenClaim.unopened)
    expect(sent("open")).toBe(1)
    expect(sent("cancel-open")).toBe(1)

    interrupted = true
    expect(opener.open().status).toBe(MEDIA_ERRNO.intr)
    interrupted = false
    waiting = () => grant.dispose()
    expect(opener.open().status).toBe(MEDIA_ERRNO.pipe)
    await grant.retired()
    expect(grant.serviceProven()).toBe(true)
  } finally {
    opener.guest.detach()
    sibling.guest.detach()
    await owner.dispose()
    grant.settleGuestStop({ everPosted: true, guestProven: true, exposed: false })
  }
})

test("exposure on any thread defers every shared media buffer until proof and collection", async () => {
  const { owner, grant, collect, runtime } = threadedGrant()
  const initial = grant.attachThread()
  const { shared, revocation } = grant.connection
  try {
    grant.exposeCharges()
    grant.exposeCharges()
    grant.attachThread().closeUnposted()
    collect(revocation)
    expect(grant.charges.every((charge) => charge.deferred)).toBe(true)
    initial.revoke()
    grant.dispose()
    await grant.retired()
    grant.settleGuestStop({ everPosted: true, guestProven: true, exposed: false })
    expect(grant.charges.every((charge) => !charge.deferred)).toBe(true)
    for (const charge of grant.charges) charge.release()
    expect(runtime.snapshot().reservedBytes).toBe(6_619_456 - revocation.byteLength)
    for (const value of Object.values(shared)) {
      if (value instanceof SharedArrayBuffer) collect(value)
    }
    expect(runtime.snapshot().reservedBytes).toBe(0)
    expect(runtime.snapshot().debtBytes).toBe(0)
  } finally {
    initial.port.close()
    await owner.dispose()
  }
})
