import { describe, expect, test } from "bun:test"
import {
  SharedMemoryAdmissionError,
  SharedMemoryLedger,
  bytes,
  declareSharedMemoryPlatform,
  type ReservationAllocator,
} from "../memory/reservations.js"
import { GrantRevocation, OpenControl } from "../browser/display/protocol.js"
import { GPU_COMMAND_HEADER_BYTES } from "../browser/display/generated/graphics-layout.js"
import { GPU_TERMINAL } from "../browser/gpu/protocol.js"
import { RecordRing } from "../browser/gpu/ring.js"
import {
  createMediaOwner,
  settleMediaCharges,
  type MediaGrantOptions,
  type MediaSession,
  type OwnedMediaGrant,
  type RuntimeMedia,
} from "../browser/media/owner.js"
import { MediaCommandOpcode, MediaCodecKind } from "../browser/media/protocol.js"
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
    const mediaApi: RuntimeMedia = owner.media
    const session: MediaSession = mediaApi.createMediaSession()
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

    // All affected charges across BOTH connections became permanent unproven debt!
    expect(runtime.snapshot().debtBytes).toBe(totalReserved)
    await owner.dispose().catch(() => {})
    expect(runtime.snapshot().debtBytes).toBe(totalReserved)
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
