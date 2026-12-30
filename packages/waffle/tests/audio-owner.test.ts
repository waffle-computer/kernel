import { describe, expect, test } from "bun:test"
import {
  AUDIO_ERRNO,
  AUDIO_HEADER_BYTES,
  AUDIO_LIMITS,
  AUDIO_REVOCATION_BYTES,
  AudioContextStateCode,
  AudioContextStateName,
  AudioDirection,
  AudioGuestMessageType,
  AudioHeaderWord,
  AudioOpenStatus,
  AudioSlotState,
  type OwnedAudioGrant,
} from "../browser/audio/protocol.js"
import type { AudioMediaStreamLike, AudioMediaTrackLike } from "../browser/audio/owner.js"
import { AudioPcmRing } from "../browser/audio/ring.js"
import { bytes, declareSharedMemoryPlatform } from "../memory/platform.js"
import { SharedMemoryAdmissionError, SharedMemoryLedger } from "../memory/reservations.js"
import { collectGarbage } from "./collect-garbage.js"
import {
  createFakeAudioHarness,
  createFakeTrack,
  openSlotThroughPort,
  waitUntil,
} from "./helpers/audio-harness.js"

function boundedPlatform(budgetBytes: number) {
  return declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(budgetBytes),
    counts: { fixedBuffer: true, sharedMemory: true, privateMemory: false },
  })
}

function withheldFinalization(budgetBytes: number) {
  const platform = boundedPlatform(budgetBytes)
  const registrations = new Map<object, number[]>()
  let callback!: (id: number) => void
  const ledger = new SharedMemoryLedger(platform, undefined, (receive) => {
    callback = receive
    return {
      register(target: object, id: number) {
        const list = registrations.get(target) ?? []
        list.push(id)
        registrations.set(target, list)
      },
    }
  })
  const collect = (target: object) => {
    const ids = registrations.get(target)
    if (!ids) return
    registrations.delete(target)
    for (const id of ids) callback(id)
  }
  return { platform, ledger, collect }
}

describe("browser/audio page owner lifecycle, capabilities, and capture safety", () => {
  test("validates directional grant options and stays completely lazy until first open", async () => {
    const { ledger, platform } = withheldFinalization(8 * 1024 * 1024)
    const reservations = ledger.openRuntime(platform)
    const harness = createFakeAudioHarness({ reservations })

    expect(harness.owner.state).toBe(AudioContextStateName.UNINITIALIZED)
    expect(harness.stats.contextCreations).toBe(0)

    expect(() => harness.owner.grant({})).toThrow(TypeError)
    expect(() => harness.owner.grant({ playback: "yes" as unknown as boolean })).toThrow(TypeError)
    expect(() => harness.owner.grant({ playback: true, maxCaptureStreams: 1 })).toThrow(RangeError)
    expect(() => harness.owner.grant({ capture: true, maxPlaybackStreams: 1 })).toThrow(RangeError)
    expect(() => harness.owner.grant({ playback: true, maxPlaybackStreams: 9 })).toThrow(RangeError)
    expect(() => harness.owner.grant({ capture: true, maxCaptureStreams: 5 })).toThrow(RangeError)
    expect(() => harness.owner.grant({ playback: true, slotBytes: 4096 })).toThrow(RangeError)
    expect(() => harness.owner.grant({ playback: true, slotBytes: 16 * 1024 + 512 })).toThrow(
      RangeError,
    )

    // Session creation allocates 0 B until an eligible image actually mints a grant.
    const openedGrants: OwnedAudioGrant[] = []
    const session = harness.owner.createAudioSession({ playback: true }, (grant) =>
      openedGrants.push(grant),
    )
    expect(reservations.snapshot().reservedBytes).toBe(0)
    expect(harness.stats.contextCreations).toBe(0)

    const grant = session.mintGrant(101)
    expect(openedGrants).toEqual([grant])
    expect(grant.playback).toBe(true)
    expect(grant.capture).toBe(false)
    expect(grant.maxPlaybackStreams).toBe(1)
    expect(grant.maxCaptureStreams).toBe(0)
    expect(grant.connection.slots.length).toBe(1)
    expect(harness.stats.contextCreations).toBe(0)
    expect(reservations.snapshot().reservedBytes).toBe(
      AUDIO_REVOCATION_BYTES + AUDIO_HEADER_BYTES + AUDIO_LIMITS.defaultSlotBytes,
    )

    session.dispose()
    await grant.retired()
    grant.settleCharges({ everPosted: true, guestProven: true })
    expect(reservations.snapshot().reservedBytes).toBe(0)
    expect(reservations.snapshot().debtBytes).toBe(0)
    await harness.owner.dispose()
  })

  test("stops late getUserMedia tracks immediately after revoke without blocking teardown", async () => {
    let resolveMedia!: (stream: AudioMediaStreamLike) => void
    let lateTrackStopped = 0
    const harness = createFakeAudioHarness({
      getUserMedia: () =>
        new Promise((resolve) => {
          resolveMedia = resolve
        }),
    })

    const grant = harness.owner.grant({ capture: true })
    const slot = grant.connection.slots[0]!
    const header = new Int32Array(slot.buffer, 0, AUDIO_HEADER_BYTES / 4)
    Atomics.store(header, AudioHeaderWord.SLOT_STATE, AudioSlotState.OPENING)
    grant.connection.port.postMessage({
      type: AudioGuestMessageType.OPEN,
      slotIndex: 0,
      generation: 1,
      direction: AudioDirection.CAPTURE,
      channels: 1,
      sampleRate: 48_000,
      ringFrames: 0,
      flags: 0,
    })

    await waitUntil(() => harness.stats.getUserMediaCalls === 1)

    // Revoke while getUserMedia is still pending: retired() settles immediately without awaiting it.
    grant.dispose()
    await grant.retired()
    expect(Atomics.load(header, AudioHeaderWord.OPEN_STATUS)).toBe(AUDIO_ERRNO.PIPE)
    expect(harness.stats.sourceConnections).toBe(0)

    // Late permission resolution stops all returned tracks immediately without connecting a source.
    resolveMedia({
      getAudioTracks: () => [
        createFakeTrack(() => {
          lateTrackStopped++
        }),
      ],
    })
    await waitUntil(() => lateTrackStopped === 1)
    expect(harness.stats.sourceConnections).toBe(0)
    await harness.owner.dispose()
  })

  test("coalesces concurrent capture consumers and stops tracks only when the last consumer leaves", async () => {
    const harness = createFakeAudioHarness()
    const grantA = harness.owner.grant({ capture: true })
    const grantB = harness.owner.grant({ capture: true })

    const [statusA, statusB] = await Promise.all([
      openSlotThroughPort(grantA, 0, AudioDirection.CAPTURE, 1),
      openSlotThroughPort(grantB, 0, AudioDirection.CAPTURE, 1),
    ])
    expect(statusA).toBe(AudioOpenStatus.READY)
    expect(statusB).toBe(AudioOpenStatus.READY)
    expect(harness.stats.getUserMediaCalls).toBe(1)
    expect(harness.stats.sourceConnections).toBe(1)
    expect(harness.stats.stoppedTracks).toBe(0)

    // Revoking grantA leaves grantB's capture active and tracks running.
    grantA.dispose()
    await grantA.retired()
    expect(harness.stats.stoppedTracks).toBe(0)
    expect(harness.engine()!.attachedCaptureCount).toBe(1)

    // Revoking last consumer stops tracks and disconnects source immediately.
    grantB.dispose()
    await grantB.retired()
    expect(harness.stats.stoppedTracks).toBe(1)
    expect(harness.stats.sourceDisconnections).toBe(1)
    expect(harness.engine()!.attachedCaptureCount).toBe(0)
    await harness.owner.dispose()
  })

  test("scoped grant revocation preserves sibling audio clients; dispose shuts down shared mixer", async () => {
    const harness = createFakeAudioHarness()
    const grantA = harness.owner.grant({ playback: true })
    const grantB = harness.owner.grant({ playback: true })

    expect(await openSlotThroughPort(grantA, 0, AudioDirection.PLAYBACK, 2)).toBe(
      AudioOpenStatus.READY,
    )
    expect(await openSlotThroughPort(grantB, 0, AudioDirection.PLAYBACK, 2)).toBe(
      AudioOpenStatus.READY,
    )
    expect(harness.engine()!.attachedPlaybackCount).toBe(2)

    const ringB = new AudioPcmRing(grantB.connection.slots[0]!.buffer)
    const sample = new Float32Array(512 * 2).fill(0.25)
    ringB.writePlaybackBytes(new Uint8Array(sample.buffer), 512)

    // Revoke Client A only.
    grantA.dispose()
    await grantA.retired()
    expect(harness.owner.state).toBe(AudioContextStateName.RUNNING)
    expect(harness.engine()!.attachedPlaybackCount).toBe(1)

    // Client B continues rendering audio cleanly.
    const rendered = harness.renderQuantum()
    expect(rendered.alive).toBe(true)
    expect(rendered.outL[0]).toBeCloseTo(0.25, 5)
    expect(harness.stats.contextCloses).toBe(0)

    // Global dispose shuts down shared mixer and closes AudioContext.
    await harness.owner.dispose()
    expect(harness.owner.state).toBe(AudioContextStateName.CLOSED)
    expect(harness.stats.contextCloses).toBe(1)
    expect(harness.renderQuantum().alive).toBe(false)
  })

  test("processorerror marks live slots terminal with -EIO, wakes waiters, stops capture, and rejects resume timeout", async () => {
    const harness = createFakeAudioHarness({
      initialState: AudioContextStateName.SUSPENDED,
      hangResume: true,
      resumeTimeoutMs: 40,
    })

    await expect(harness.owner.resume({ timeoutMs: 30 })).rejects.toThrow(/timed out/)
    expect(harness.owner.state).toBe(AudioContextStateName.SUSPENDED)

    const grant = harness.owner.grant({ playback: true, capture: true })
    expect(await openSlotThroughPort(grant, 0, AudioDirection.PLAYBACK, 2)).toBe(
      AudioOpenStatus.READY,
    )
    expect(await openSlotThroughPort(grant, 1, AudioDirection.CAPTURE, 1)).toBe(
      AudioOpenStatus.READY,
    )

    const header0 = new Int32Array(grant.connection.slots[0]!.buffer, 0, AUDIO_HEADER_BYTES / 4)
    const wakeBefore = Atomics.load(header0, AudioHeaderWord.WAKE)

    harness.triggerProcessorError()

    expect(harness.owner.state).toBe(AudioContextStateName.CLOSED)
    expect(Atomics.load(header0, AudioHeaderWord.TERMINAL_ERRNO)).toBe(AUDIO_ERRNO.IO)
    expect(Atomics.load(header0, AudioHeaderWord.CONTEXT_STATE)).toBe(AudioContextStateCode.CLOSED)
    expect(Atomics.load(header0, AudioHeaderWord.WAKE)).toBeGreaterThan(wakeBefore)
    expect(harness.stats.stoppedTracks).toBe(1)
    expect(grant.serviceProven).toBe(false)

    await harness.owner.dispose()
  })
})

describe("browser/audio shared-memory ledger and BufferCharge refund proofs", () => {
  test("rolls back partial ENOMEM allocations and never-posted epochs cleanly", async () => {
    // Budget fits 1 slot + revocation (16 KiB + 256 + 64 = 16,704 B), not 2 slots.
    const { ledger, platform } = withheldFinalization(24 * 1024)
    const reservations = ledger.openRuntime(platform)
    const harness = createFakeAudioHarness({ reservations })

    expect(() =>
      harness.owner.grant({ playback: true, maxPlaybackStreams: 2, slotBytes: 16 * 1024 }),
    ).toThrow(SharedMemoryAdmissionError)
    expect(reservations.snapshot().reservedBytes).toBe(0)
    expect(reservations.snapshot().debtBytes).toBe(0)

    const grant = harness.owner.grant({ playback: true, slotBytes: 16 * 1024 })
    expect(reservations.snapshot().reservedBytes).toBe(
      AUDIO_REVOCATION_BYTES + AUDIO_HEADER_BYTES + 16 * 1024,
    )
    grant.dispose()
    await grant.retired()
    grant.settleCharges({ everPosted: false, guestProven: false })
    expect(reservations.snapshot().reservedBytes).toBe(0)
    expect(reservations.snapshot().debtBytes).toBe(0)
    await harness.owner.dispose()
  })

  test("failed secondary launch after sibling post keeps backing charged until sibling stops; exposed charges retire on GC both before and after proof", async () => {
    const { ledger, platform, collect } = withheldFinalization(4 * 1024 * 1024)
    const reservations = ledger.openRuntime(platform)
    const harness = createFakeAudioHarness({ reservations })

    // 1. Private multi-thread grant: secondary thread launch fails unposted, sibling stays live.
    const privateGrant = harness.owner.grant({ playback: true, slotBytes: 16 * 1024 })
    const thread1 = privateGrant.attachThread()
    const thread2 = privateGrant.attachThread()
    // Secondary thread launch failed before post: only closes its own port.
    thread2.closeUnposted()
    expect(reservations.snapshot().reservedBytes).toBeGreaterThan(0)

    // Service retires independently of guest stop; charges stay deferred until guest stop proof.
    privateGrant.dispose()
    await privateGrant.retired()
    expect(privateGrant.serviceProven).toBe(true)
    expect(reservations.snapshot().reservedBytes).toBeGreaterThan(0)

    // Sibling thread stops cleanly -> 0 B reserved, 0 B debt.
    thread1.revoke()
    privateGrant.settleCharges({ everPosted: true, guestProven: true })
    expect(reservations.snapshot().reservedBytes).toBe(0)
    expect(reservations.snapshot().debtBytes).toBe(0)

    // 2. Exposed grant A: GC collection happens BEFORE positive proof -> undefer() retires immediately.
    const exposedBefore = harness.owner.grant({ playback: true, slotBytes: 16 * 1024 })
    exposedBefore.exposeCharges()
    collect(exposedBefore.connection.revocation)
    collect(exposedBefore.connection.slots[0]!.buffer)
    expect(reservations.snapshot().reservedBytes).toBeGreaterThan(0)
    exposedBefore.dispose()
    await exposedBefore.retired()
    exposedBefore.settleCharges({ everPosted: true, guestProven: true })
    expect(reservations.snapshot().reservedBytes).toBe(0)
    expect(reservations.snapshot().debtBytes).toBe(0)

    // 3. Exposed grant B: positive proof (undefer()) happens BEFORE GC collection -> retires on GC.
    const exposedAfter = harness.owner.grant({ playback: true, slotBytes: 16 * 1024 })
    exposedAfter.exposeCharges()
    exposedAfter.dispose()
    await exposedAfter.retired()
    exposedAfter.settleCharges({ everPosted: true, guestProven: true })
    // Still reserved until GC collects the exposed wrappers!
    expect(reservations.snapshot().reservedBytes).toBe(
      AUDIO_REVOCATION_BYTES + AUDIO_HEADER_BYTES + 16 * 1024,
    )
    collect(exposedAfter.connection.revocation)
    collect(exposedAfter.connection.slots[0]!.buffer)
    expect(reservations.snapshot().reservedBytes).toBe(0)
    expect(reservations.snapshot().debtBytes).toBe(0)

    await harness.owner.dispose()
  })

  test("unproven worklet detach and unproven guest exit transition charges into permanent debt", async () => {
    const { ledger, platform } = withheldFinalization(4 * 1024 * 1024)
    const reservations = ledger.openRuntime(platform)
    const harness = createFakeAudioHarness({ reservations, detachTimeoutMs: 40 })

    // 1. Failed worklet detach turns backing into permanent debt and retires slot.
    const detachFailGrant = harness.owner.grant({ playback: true, slotBytes: 16 * 1024 })
    expect(await openSlotThroughPort(detachFailGrant, 0, AudioDirection.PLAYBACK, 2)).toBe(
      AudioOpenStatus.READY,
    )
    harness.setIgnoreDetach(true)
    detachFailGrant.dispose()
    await detachFailGrant.retired()
    expect(detachFailGrant.serviceProven).toBe(false)
    detachFailGrant.settleCharges({ everPosted: true, guestProven: true })
    const expectedGrantBytes = AUDIO_REVOCATION_BYTES + AUDIO_HEADER_BYTES + 16 * 1024
    expect(reservations.snapshot().debtBytes).toBe(expectedGrantBytes)

    // 2. Unproven guest exit also converts backing into permanent debt.
    harness.setIgnoreDetach(false)
    const guestFailGrant = harness.owner.grant({ playback: true, slotBytes: 16 * 1024 })
    guestFailGrant.dispose()
    await guestFailGrant.retired()
    expect(guestFailGrant.serviceProven).toBe(true)
    guestFailGrant.settleCharges({ everPosted: true, guestProven: false })
    expect(reservations.snapshot().debtBytes).toBe(expectedGrantBytes * 2)

    await harness.owner.dispose()
  })

  test("withheld attach reply keeps attachment outstanding for detach proof, and revoke during attach shares one detach promise", async () => {
    const { ledger, platform } = withheldFinalization(4 * 1024 * 1024)
    const reservations = ledger.openRuntime(platform)
    const harness = createFakeAudioHarness({ reservations, detachTimeoutMs: 40 })

    // (a) Withheld attach reply + withheld detach reply -> detach is still sent, slot retires, unproven debt.
    harness.setWithholdAttachAck(true)
    harness.setIgnoreDetach(true)
    const grantA = harness.owner.grant({ playback: true, slotBytes: 16 * 1024 })
    const statusA = await openSlotThroughPort(grantA, 0, AudioDirection.PLAYBACK, 2)
    expect(statusA).toBe(AUDIO_ERRNO.IO)
    expect(harness.stats.attachCommandsSent).toBe(1)
    expect(harness.stats.detachCommandsSent).toBe(1)
    const hdrA = new Int32Array(grantA.connection.slots[0]!.buffer, 0, AUDIO_HEADER_BYTES / 4)
    expect(Atomics.load(hdrA, AudioHeaderWord.SLOT_STATE)).toBe(AudioSlotState.RETIRED)
    expect(grantA.serviceProven).toBe(false)
    grantA.dispose()
    await grantA.retired()
    expect(grantA.serviceProven).toBe(false)
    grantA.settleCharges({ everPosted: true, guestProven: true })
    const grantBytes = AUDIO_REVOCATION_BYTES + AUDIO_HEADER_BYTES + 16 * 1024
    expect(reservations.snapshot().debtBytes).toBe(grantBytes)

    // (b) Revoke during in-flight attach, then deliver ATTACH_ACK followed by DETACH_ACK -> 1 detach, 0 new debt.
    harness.setWithholdAttachAck(false)
    harness.setIgnoreDetach(false)
    harness.setHoldWorkletReplies(true)
    const detachesBefore = harness.stats.detachCommandsSent
    const grantB = harness.owner.grant({ playback: true, slotBytes: 16 * 1024 })
    const hdrB = new Int32Array(grantB.connection.slots[0]!.buffer, 0, AUDIO_HEADER_BYTES / 4)
    Atomics.store(hdrB, AudioHeaderWord.SLOT_STATE, AudioSlotState.OPENING)
    grantB.connection.port.postMessage({
      type: AudioGuestMessageType.OPEN,
      slotIndex: 0,
      generation: 1,
      direction: AudioDirection.PLAYBACK,
      channels: 2,
      sampleRate: 48_000,
      ringFrames: 0,
      flags: 0,
    })
    await waitUntil(() => harness.pendingWorkletReplyCount() === 1)

    // Revoke before ATTACH_ACK arrives; queues exactly one DETACH and waits for DETACH_ACK.
    grantB.dispose()
    await waitUntil(() => harness.pendingWorkletReplyCount() === 2)
    expect(harness.stats.detachCommandsSent).toBe(detachesBefore + 1)

    // Deliver ATTACH_ACK first, then DETACH_ACK -> single shared detach promise settles cleanly.
    expect(harness.flushNextWorkletReply()).toBe(true)
    await Bun.sleep(5)
    expect(harness.stats.detachCommandsSent).toBe(detachesBefore + 1)
    expect(harness.flushNextWorkletReply()).toBe(true)
    await grantB.retired()
    expect(grantB.serviceProven).toBe(true)
    grantB.settleCharges({ everPosted: true, guestProven: true })
    expect(reservations.snapshot().debtBytes).toBe(grantBytes)

    await harness.owner.dispose()
  })

  test("CANCEL_OPEN racing READY and CANCEL_OPEN during unanswered getUserMedia both recycle slot cleanly", async () => {
    // (a) CANCEL_OPEN delivered after page already published READY/OPEN -> closes and recycles to generation 2.
    const harnessA = createFakeAudioHarness()
    const grantA = harnessA.owner.grant({ playback: true, slotBytes: 16 * 1024 })
    const hdrA = new Int32Array(grantA.connection.slots[0]!.buffer, 0, AUDIO_HEADER_BYTES / 4)
    expect(await openSlotThroughPort(grantA, 0, AudioDirection.PLAYBACK, 2)).toBe(
      AudioOpenStatus.READY,
    )
    expect(Atomics.load(hdrA, AudioHeaderWord.SLOT_STATE)).toBe(AudioSlotState.OPEN)

    grantA.connection.port.postMessage({
      type: AudioGuestMessageType.CANCEL_OPEN,
      slotIndex: 0,
      generation: 1,
    })
    await waitUntil(
      () =>
        Atomics.load(hdrA, AudioHeaderWord.SLOT_STATE) === AudioSlotState.FREE &&
        Atomics.load(hdrA, AudioHeaderWord.GENERATION) === 2,
    )
    expect(harnessA.engine()!.attachedPlaybackCount).toBe(0)
    grantA.dispose()
    await grantA.retired()
    await harnessA.owner.dispose()

    // (b) CANCEL_OPEN during unanswered getUserMedia releases slot immediately and stops late tracks.
    let resolveMedia!: (stream: AudioMediaStreamLike) => void
    let lateStops = 0
    const harnessB = createFakeAudioHarness({
      getUserMedia: () =>
        new Promise((resolve) => {
          resolveMedia = resolve
        }),
    })
    const grantB = harnessB.owner.grant({ capture: true, slotBytes: 16 * 1024 })
    const hdrB = new Int32Array(grantB.connection.slots[0]!.buffer, 0, AUDIO_HEADER_BYTES / 4)
    Atomics.store(hdrB, AudioHeaderWord.SLOT_STATE, AudioSlotState.OPENING)
    grantB.connection.port.postMessage({
      type: AudioGuestMessageType.OPEN,
      slotIndex: 0,
      generation: 1,
      direction: AudioDirection.CAPTURE,
      channels: 1,
      sampleRate: 48_000,
      ringFrames: 0,
      flags: 0,
    })
    await waitUntil(() => harnessB.stats.getUserMediaCalls === 1)

    Atomics.store(hdrB, AudioHeaderWord.SLOT_STATE, AudioSlotState.CLOSING)
    grantB.connection.port.postMessage({
      type: AudioGuestMessageType.CANCEL_OPEN,
      slotIndex: 0,
      generation: 1,
    })
    // Slot recycles to FREE gen 2 WITHOUT waiting for getUserMedia to settle!
    await waitUntil(
      () =>
        Atomics.load(hdrB, AudioHeaderWord.SLOT_STATE) === AudioSlotState.FREE &&
        Atomics.load(hdrB, AudioHeaderWord.GENERATION) === 2,
    )

    // Late permission settlement stops tracks immediately and does not corrupt generation 2.
    resolveMedia({
      getAudioTracks: () => [
        createFakeTrack(() => {
          lateStops++
        }),
      ],
    })
    await waitUntil(() => lateStops === 1)
    expect(Atomics.load(hdrB, AudioHeaderWord.GENERATION)).toBe(2)
    expect(Atomics.load(hdrB, AudioHeaderWord.SLOT_STATE)).toBe(AudioSlotState.FREE)
    grantB.dispose()
    await grantB.retired()
    await harnessB.owner.dispose()
  })

  test("thread exit dropping queued CLOSE still stops last capture track and recycles slot for sibling", async () => {
    const harness = createFakeAudioHarness()
    const grant = harness.owner.grant({ capture: true, slotBytes: 16 * 1024 })
    const thread1 = grant.attachThread()
    const thread2 = grant.attachThread()
    const hdr = new Int32Array(grant.connection.slots[0]!.buffer, 0, AUDIO_HEADER_BYTES / 4)

    // Thread 1 opens capture stream.
    Atomics.store(hdr, AudioHeaderWord.SLOT_STATE, AudioSlotState.OPENING)
    thread1.port.postMessage({
      type: AudioGuestMessageType.OPEN,
      slotIndex: 0,
      generation: 1,
      direction: AudioDirection.CAPTURE,
      channels: 1,
      sampleRate: 48_000,
      ringFrames: 0,
      flags: 0,
    })
    await waitUntil(() => Atomics.load(hdr, AudioHeaderWord.SLOT_STATE) === AudioSlotState.OPEN)
    expect(harness.stats.stoppedTracks).toBe(0)

    // Thread 1 sets CLOSING, queues CLOSE, and immediately detaches + revokes port before delivery.
    Atomics.store(hdr, AudioHeaderWord.SLOT_STATE, AudioSlotState.CLOSING)
    thread1.port.postMessage({
      type: AudioGuestMessageType.CLOSE,
      slotIndex: 0,
      generation: 1,
    })
    thread1.port.close()
    thread1.revoke()

    // Reconciliation stops the last mic track and recycles the slot to FREE gen 2 for sibling Thread 2.
    await waitUntil(
      () =>
        harness.stats.stoppedTracks === 1 &&
        Atomics.load(hdr, AudioHeaderWord.SLOT_STATE) === AudioSlotState.FREE &&
        Atomics.load(hdr, AudioHeaderWord.GENERATION) === 2,
    )
    expect(harness.engine()!.attachedCaptureCount).toBe(0)

    // Sibling Thread 2 can immediately reuse the recycled capture slot!
    Atomics.store(hdr, AudioHeaderWord.SLOT_STATE, AudioSlotState.OPENING)
    Atomics.store(hdr, AudioHeaderWord.OPEN_STATUS, AudioOpenStatus.PENDING)
    thread2.port.postMessage({
      type: AudioGuestMessageType.OPEN,
      slotIndex: 0,
      generation: 2,
      direction: AudioDirection.CAPTURE,
      channels: 1,
      sampleRate: 48_000,
      ringFrames: 0,
      flags: 0,
    })
    await waitUntil(() => Atomics.load(hdr, AudioHeaderWord.SLOT_STATE) === AudioSlotState.OPEN)

    thread2.revoke()
    grant.dispose()
    await grant.retired()
    await harness.owner.dispose()
  })

  test("long-lived AudioSession drops retired image grants so exposed buffers can be collected while siblings stay live", async () => {
    const { ledger, platform, collect } = withheldFinalization(4 * 1024 * 1024)
    const reservations = ledger.openRuntime(platform)
    const harness = createFakeAudioHarness({ reservations })
    const session = harness.owner.createAudioSession({ playback: true, slotBytes: 16 * 1024 })
    const grantBytes = AUDIO_REVOCATION_BYTES + AUDIO_HEADER_BYTES + 16 * 1024

    const sibling = session.mintGrant(99)
    expect(reservations.snapshot().reservedBytes).toBe(grantBytes)

    // Repeated image retirements release retired entries from the session while sibling stays live.
    for (let imageId = 1; imageId <= 3; imageId++) {
      const transient = session.mintGrant(imageId)
      transient.exposeCharges()
      const revBuf = transient.connection.revocation
      const slotBuf = transient.connection.slots[0]!.buffer
      transient.dispose()
      await transient.retired()
      transient.settleCharges({ everPosted: true, guestProven: true })
      collect(revBuf)
      collect(slotBuf)
      expect(reservations.snapshot().reservedBytes).toBe(grantBytes)
    }

    // Re-minting a retired imageId returns a brand-new live grant (proving session dropped the old entry).
    const reminted = session.mintGrant(1)
    expect(reminted.id).not.toBe(sibling.id)
    expect(reservations.snapshot().reservedBytes).toBe(grantBytes * 2)

    session.dispose()
    await Promise.all([sibling.retired(), reminted.retired()])
    sibling.settleCharges({ everPosted: true, guestProven: true })
    reminted.settleCharges({ everPosted: true, guestProven: true })
    expect(reservations.snapshot().reservedBytes).toBe(0)
    expect(reservations.snapshot().debtBytes).toBe(0)
    await harness.owner.dispose()
  })

  test("disposing capture grant one microtask after source connect prevents late ATTACH and freezes retired proof", async () => {
    const { ledger, platform } = withheldFinalization(4 * 1024 * 1024)
    const reservations = ledger.openRuntime(platform)
    let resolveMedia!: (stream: AudioMediaStreamLike) => void
    let grant!: OwnedAudioGrant
    let sourceTrackStops = 0
    const harness = createFakeAudioHarness({
      reservations,
      detachTimeoutMs: 30,
      getUserMedia: () =>
        new Promise((resolve) => {
          resolveMedia = resolve
        }),
      onSourceConnected: () => {
        // Yield one microtask after source.connect() — right when acquireSlotCapture returns
        // to handleOpenMessage — then dispose the grant before ATTACH can be posted.
        queueMicrotask(() => {
          grant.dispose()
        })
      },
    })
    // If an ATTACH had raced past dispose(), withholding DETACH_ACK would expose unproven debt.
    harness.setIgnoreDetach(true)

    grant = harness.owner.grant({ capture: true, slotBytes: 16 * 1024 })
    const hdr = new Int32Array(grant.connection.slots[0]!.buffer, 0, AUDIO_HEADER_BYTES / 4)
    Atomics.store(hdr, AudioHeaderWord.SLOT_STATE, AudioSlotState.OPENING)
    grant.connection.port.postMessage({
      type: AudioGuestMessageType.OPEN,
      slotIndex: 0,
      generation: 1,
      direction: AudioDirection.CAPTURE,
      channels: 1,
      sampleRate: 48_000,
      ringFrames: 0,
      flags: 0,
    })
    await waitUntil(() => harness.stats.getUserMediaCalls === 1)

    resolveMedia({
      getAudioTracks: () => [
        createFakeTrack(() => {
          sourceTrackStops++
        }),
      ],
    })
    await grant.retired()
    await Bun.sleep(60)

    expect(harness.stats.sourceConnections).toBe(1)
    expect(harness.stats.attachCommandsSent).toBe(0)
    expect(sourceTrackStops).toBe(1)
    expect(grant.serviceProven).toBe(true)
    grant.settleCharges({ everPosted: true, guestProven: true })
    expect(reservations.snapshot().reservedBytes).toBe(0)
    expect(reservations.snapshot().debtBytes).toBe(0)
    await harness.owner.dispose()
  })

  test("unanswered getUserMedia prompt does not retain retired capture grants or slot SABs", async () => {
    const harness = createFakeAudioHarness({
      getUserMedia: () => new Promise(() => {}),
    })

    const openAndRevokeOne = async (): Promise<{
      readonly grantRef: WeakRef<OwnedAudioGrant>
      readonly bufferRef: WeakRef<SharedArrayBuffer>
    }> => {
      const grant = harness.owner.grant({ capture: true, slotBytes: 16 * 1024 })
      const slotBuffer = grant.connection.slots[0]!.buffer
      const grantRef = new WeakRef(grant)
      const bufferRef = new WeakRef(slotBuffer)
      const hdr = new Int32Array(slotBuffer, 0, AUDIO_HEADER_BYTES / 4)
      Atomics.store(hdr, AudioHeaderWord.SLOT_STATE, AudioSlotState.OPENING)
      grant.connection.port.postMessage({
        type: AudioGuestMessageType.OPEN,
        slotIndex: 0,
        generation: 1,
        direction: AudioDirection.CAPTURE,
        channels: 1,
        sampleRate: 48_000,
        ringFrames: 0,
        flags: 0,
      })
      await waitUntil(() => harness.stats.getUserMediaCalls === 1)
      // Allow MessagePort delivery so every consumer registers its waiter on the shared prompt.
      await Bun.sleep(5)
      grant.dispose()
      await grant.retired()
      grant.connection.port.close()
      return { grantRef, bufferRef }
    }

    const refs: {
      readonly grantRef: WeakRef<OwnedAudioGrant>
      readonly bufferRef: WeakRef<SharedArrayBuffer>
    }[] = []
    for (let i = 0; i < 6; i++) {
      refs.push(await openAndRevokeOne())
    }
    // Scrub JSC's last-entry inline cache with an unrelated playback grant (never touches getUserMedia).
    const scrub = harness.owner.grant({ playback: true, slotBytes: 16 * 1024 })
    scrub.dispose()
    await scrub.retired()
    scrub.connection.port.close()

    const allCollected = () => {
      for (const entry of refs) {
        if (entry.bufferRef.deref() !== undefined || entry.grantRef.deref() !== undefined) {
          return false
        }
      }
      return true
    }
    const settled = await collectGarbage(allCollected)
    expect(harness.stats.getUserMediaCalls).toBe(1)
    expect(settled).toBe(true)
    expect(refs.filter((entry) => entry.bufferRef.deref() === undefined).length).toBe(refs.length)
    expect(refs.filter((entry) => entry.grantRef.deref() === undefined).length).toBe(refs.length)
    await harness.owner.dispose()
  })

  test("late getUserMedia rejection or resolution after processorerror never overwrites -EIO OPEN_STATUS", async () => {
    for (const outcome of ["reject", "resolve"] as const) {
      let resolveMedia!: (stream: AudioMediaStreamLike) => void
      let rejectMedia!: (error: unknown) => void
      let lateTrackStops = 0
      const harness = createFakeAudioHarness({
        getUserMedia: () =>
          new Promise((resolve, reject) => {
            resolveMedia = resolve
            rejectMedia = reject
          }),
      })

      // Initialize the shared mixer before opening the capture slot.
      const warmup = harness.owner.grant({ playback: true, slotBytes: 16 * 1024 })
      expect(await openSlotThroughPort(warmup, 0, AudioDirection.PLAYBACK, 2)).toBe(
        AudioOpenStatus.READY,
      )

      const captureGrant = harness.owner.grant({ capture: true, slotBytes: 16 * 1024 })
      const hdr = new Int32Array(
        captureGrant.connection.slots[0]!.buffer,
        0,
        AUDIO_HEADER_BYTES / 4,
      )
      Atomics.store(hdr, AudioHeaderWord.SLOT_STATE, AudioSlotState.OPENING)
      captureGrant.connection.port.postMessage({
        type: AudioGuestMessageType.OPEN,
        slotIndex: 0,
        generation: 1,
        direction: AudioDirection.CAPTURE,
        channels: 1,
        sampleRate: 48_000,
        ringFrames: 0,
        flags: 0,
      })
      await waitUntil(() => harness.stats.getUserMediaCalls === 1)

      // Mixer faults first -> OPEN_STATUS becomes -EIO.
      harness.triggerProcessorError()
      expect(Atomics.load(hdr, AudioHeaderWord.OPEN_STATUS)).toBe(AUDIO_ERRNO.IO)

      // Late mic prompt rejection/resolution settles afterward -> must NEVER overwrite -EIO!
      if (outcome === "reject") {
        rejectMedia(new DOMException("Permission denied", "NotAllowedError"))
      } else {
        resolveMedia({
          getAudioTracks: () => [
            createFakeTrack(() => {
              lateTrackStops++
            }),
          ],
        })
      }
      await Bun.sleep(20)
      expect(Atomics.load(hdr, AudioHeaderWord.OPEN_STATUS)).toBe(AUDIO_ERRNO.IO)
      if (outcome === "resolve") expect(lateTrackStops).toBe(1)

      captureGrant.dispose()
      warmup.dispose()
      await Promise.all([captureGrant.retired(), warmup.retired()])
      await harness.owner.dispose()
    }
  })
})

test("racing capture opens stop at the runtime limit, and closing one stream admits the next", async () => {
  const harness = createFakeAudioHarness()
  const limit = AUDIO_LIMITS.maxCaptureStreamsRuntime
  const grants = Array.from({ length: limit + 1 }, () => harness.owner.grant({ capture: true }))
  const open = (grant: OwnedAudioGrant) => openSlotThroughPort(grant, 0, AudioDirection.CAPTURE, 1)
  const statuses = await Promise.all(grants.map(open))
  expect(statuses.filter((status) => status === AudioOpenStatus.READY)).toHaveLength(limit)
  expect(statuses).toContain(AUDIO_ERRNO.MFILE)
  expect(harness.engine()!.attachedCaptureCount).toBe(limit)

  const refused = grants[statuses.indexOf(AUDIO_ERRNO.MFILE)]!
  const { port, slots } = grants[statuses.indexOf(AudioOpenStatus.READY)]!.connection
  const header = new Int32Array(slots[0]!.buffer)
  Atomics.store(header, AudioHeaderWord.SLOT_STATE, AudioSlotState.CLOSING)
  port.postMessage({ type: AudioGuestMessageType.CLOSE, slotIndex: 0, generation: 1 })
  await waitUntil(() => Atomics.load(header, AudioHeaderWord.SLOT_STATE) === AudioSlotState.FREE)
  expect(await open(refused)).toBe(AudioOpenStatus.READY)
  await harness.owner.dispose()
})

test("the playback limit counts open streams across grants until a grant is revoked", async () => {
  const harness = createFakeAudioHarness()
  const { maxPlaybackStreamsPerGrant: size, maxPlaybackStreamsRuntime: limit } = AUDIO_LIMITS
  const grants = Array.from({ length: limit / size + 1 }, () =>
    harness.owner.grant({ playback: true, maxPlaybackStreams: size }),
  )
  const last = grants.at(-1)!
  const open = (stream: number) =>
    openSlotThroughPort(grants[Math.floor(stream / size)]!, stream % size, AudioDirection.PLAYBACK)
  const statuses = await Promise.all(Array.from({ length: limit }, (_, stream) => open(stream)))
  expect(new Set(statuses)).toEqual(new Set([AudioOpenStatus.READY]))
  expect(await openSlotThroughPort(last, 0, AudioDirection.PLAYBACK)).toBe(AUDIO_ERRNO.MFILE)
  // Revocation returns the streams before the mixer acknowledges their detach.
  harness.setIgnoreDetach(true)
  grants[0]!.dispose()
  expect(await openSlotThroughPort(last, 0, AudioDirection.PLAYBACK)).toBe(AudioOpenStatus.READY)
  await harness.owner.dispose()
})

test("a capture open at the runtime limit is refused without asking for the microphone", async () => {
  const harness = createFakeAudioHarness({ detachTimeoutMs: 60_000 })
  const limit = AUDIO_LIMITS.maxCaptureStreamsRuntime
  const grants = Array.from({ length: limit }, () => harness.owner.grant({ capture: true }))
  const last = harness.owner.grant({ capture: true })
  const open = (grant: OwnedAudioGrant) => openSlotThroughPort(grant, 0, AudioDirection.CAPTURE, 1)
  expect(new Set(await Promise.all(grants.map(open)))).toEqual(new Set([AudioOpenStatus.READY]))

  // The microphone stops as soon as its last stream closes, before the mixer detaches any of them.
  harness.setHoldWorkletReplies(true)
  const headers = grants.map(({ connection }) => new Int32Array(connection.slots[0]!.buffer))
  for (const [index, { connection }] of grants.entries()) {
    Atomics.store(headers[index]!, AudioHeaderWord.SLOT_STATE, AudioSlotState.CLOSING)
    connection.port.postMessage({ type: AudioGuestMessageType.CLOSE, slotIndex: 0, generation: 1 })
  }
  await waitUntil(
    () => harness.stats.stoppedTracks === 1 && harness.pendingWorkletReplyCount() === limit,
  )
  expect(await open(last)).toBe(AUDIO_ERRNO.MFILE)
  expect(harness.stats.getUserMediaCalls).toBe(1)

  harness.setHoldWorkletReplies(false)
  expect(harness.flushNextWorkletReply()).toBe(true)
  await waitUntil(() =>
    headers.some(
      (header) => Atomics.load(header, AudioHeaderWord.SLOT_STATE) === AudioSlotState.FREE,
    ),
  )
  expect(await open(last)).toBe(AudioOpenStatus.READY)
  expect(harness.stats.getUserMediaCalls).toBe(2)
  while (harness.flushNextWorkletReply());
  await harness.owner.dispose()
})

test("a closing slot is recycled however long a sibling's operation takes to finish", async () => {
  const lockTimeoutMs = 20
  const harness = createFakeAudioHarness({ reuseLockTimeoutMs: lockTimeoutMs })
  const grant = harness.owner.grant({ playback: true })
  const { connection } = grant
  const ring = new AudioPcmRing(connection.slots[0]!.buffer)
  const { header } = ring
  const stateOf = () => Atomics.load(header, AudioHeaderWord.SLOT_STATE)
  await openSlotThroughPort(grant, 0, AudioDirection.PLAYBACK)
  expect(ring.pin(1, () => {})).toEqual({ ok: true })
  Atomics.store(header, AudioHeaderWord.SLOT_STATE, AudioSlotState.CLOSING)
  connection.port.postMessage({ type: AudioGuestMessageType.CLOSE, slotIndex: 0, generation: 1 })
  await Bun.sleep(lockTimeoutMs * 5)
  expect(stateOf()).toBe(AudioSlotState.CLOSING)

  ring.unpin()
  await waitUntil(() => stateOf() === AudioSlotState.FREE)
  await harness.owner.dispose()
})

/** One microphone per `getUserMedia` call, which the test can unplug. */
function unpluggableMicrophones() {
  const tracks: AudioMediaTrackLike[] = []
  let stopped = 0
  const harness = createFakeAudioHarness({
    getUserMedia: async () => {
      const track = createFakeTrack(() => {
        stopped++
      })
      tracks.push(track)
      return { getAudioTracks: () => [track] }
    },
  })
  return {
    harness,
    stopped: () => stopped,
    unplug: (index: number) => tracks[index]!.onended?.(new Event("ended")),
  }
}

/** One channel of a microphone that gives the same sample for a whole quantum. */
const microphoneInput = (sample: number) => [new Float32Array(128).fill(sample)]

/** All samples in the ring, also those that no counter covers. */
const samplesOf = (ring: AudioPcmRing) =>
  Array.from(new Float32Array(ring.pcmBytes.buffer, ring.pcmBytes.byteOffset, ring.slotBytes / 4))

/** What a guest's read copies once it is past `pin`. */
function readPinned(ring: AudioPcmRing, frames: number): { count: number; samples: number[] } {
  const samples = new Float32Array(frames)
  const count = ring.readCaptureBytes(new Uint8Array(samples.buffer), frames)
  return { count, samples: Array.from(samples.subarray(0, Math.max(count, 0))) }
}

test("an unplugged microphone ends its recordings, and the next recording asks for a new one", async () => {
  const { harness, stopped, unplug } = unpluggableMicrophones()
  const grantA = harness.owner.grant({ capture: true })
  const grantB = harness.owner.grant({ capture: true })
  const grantC = harness.owner.grant({ capture: true })
  const ringA = new AudioPcmRing(grantA.connection.slots[0]!.buffer)
  const ringB = new AudioPcmRing(grantB.connection.slots[0]!.buffer)
  expect(await openSlotThroughPort(grantA, 0, AudioDirection.CAPTURE, 1)).toBe(
    AudioOpenStatus.READY,
  )
  expect(await openSlotThroughPort(grantB, 0, AudioDirection.CAPTURE, 1)).toBe(
    AudioOpenStatus.READY,
  )
  expect(harness.stats.getUserMediaCalls).toBe(1)
  expect(ringA.terminalErrno()).toBe(AUDIO_ERRNO.OK)

  const wakeBefore = Atomics.load(ringA.header, AudioHeaderWord.WAKE)
  unplug(0)
  expect(ringA.terminalErrno()).toBe(AUDIO_ERRNO.NODEV)
  expect(ringB.terminalErrno()).toBe(AUDIO_ERRNO.NODEV)
  expect(Atomics.load(ringA.header, AudioHeaderWord.WAKE)).toBeGreaterThan(wakeBefore)
  expect(harness.stats.sourceDisconnections).toBe(1)

  // A and B are still open, and C doesn't get the microphone that is gone.
  expect(await openSlotThroughPort(grantC, 0, AudioDirection.CAPTURE, 1)).toBe(
    AudioOpenStatus.READY,
  )
  expect(harness.stats.getUserMediaCalls).toBe(2)
  expect(harness.stats.sourceConnections).toBe(2)

  const ringC = new AudioPcmRing(grantC.connection.slots[0]!.buffer)
  harness.renderQuantum([microphoneInput(0.75)])
  expect(ringC.availableFrames()).toBe(128)
  expect(ringC.framesProcessed()).toBe(128n)
  for (const ended of [ringA, ringB]) {
    expect(ended.availableFrames()).toBe(0)
    expect(ended.framesProcessed()).toBe(0n)
    expect(samplesOf(ended)).not.toContain(0.75)
  }
  // Nobody reads an ended recording, so it has no overruns either, however long it stays open.
  const quantaInRing = Atomics.load(ringC.header, AudioHeaderWord.CAPACITY_FRAMES) / 128
  for (let quantum = 0; quantum < quantaInRing; quantum++) {
    harness.renderQuantum([microphoneInput(0.75)])
  }
  expect(Atomics.load(ringC.header, AudioHeaderWord.XRUNS)).toBe(1)
  expect(Atomics.load(ringA.header, AudioHeaderWord.XRUNS)).toBe(0)
  expect(Atomics.load(ringB.header, AudioHeaderWord.XRUNS)).toBe(0)
  expect(ringA.terminalErrno()).toBe(AUDIO_ERRNO.NODEV)

  // Closing the old recordings leaves the new microphone on.
  grantA.dispose()
  grantB.dispose()
  await Promise.all([grantA.retired(), grantB.retired()])
  expect(stopped()).toBe(1)
  expect(ringC.terminalErrno()).toBe(AUDIO_ERRNO.OK)
  grantC.dispose()
  await grantC.retired()
  expect(stopped()).toBe(2)
  await harness.owner.dispose()
})

test("a read that began before its microphone went away gets only that microphone's sound", async () => {
  const { harness, unplug } = unpluggableMicrophones()
  const grantA = harness.owner.grant({ capture: true })
  const grantC = harness.owner.grant({ capture: true })
  const ringA = new AudioPcmRing(grantA.connection.slots[0]!.buffer)
  const stateOfA = () => Atomics.load(ringA.header, AudioHeaderWord.SLOT_STATE)
  await openSlotThroughPort(grantA, 0, AudioDirection.CAPTURE, 1)
  harness.renderQuantum([microphoneInput(0.25)])
  expect(ringA.pin(1, () => {})).toEqual({ ok: true })

  unplug(0)
  await openSlotThroughPort(grantC, 0, AudioDirection.CAPTURE, 1)
  harness.renderQuantum([microphoneInput(0.75)])
  expect(ringA.pin(1, () => {})).toEqual({ ok: false, errno: AUDIO_ERRNO.NODEV })

  // Another thread closes the stream. The slot is detached, but the read keeps it from being reused.
  Atomics.store(ringA.header, AudioHeaderWord.SLOT_STATE, AudioSlotState.CLOSING)
  grantA.connection.port.postMessage({
    type: AudioGuestMessageType.CLOSE,
    slotIndex: 0,
    generation: 1,
  })
  await waitUntil(() => harness.engine()!.attachedCaptureCount === 1)
  // The page waits here only after it tried to reuse the slot and found the read.
  await waitUntil(() => Atomics.notify(ringA.header, AudioHeaderWord.CLOSE_WAKE) === 1)
  expect(stateOfA()).toBe(AudioSlotState.CLOSING)
  expect(readPinned(ringA, 256)).toEqual({ count: 128, samples: Array(128).fill(0.25) })
  expect(readPinned(ringA, 256).count).toBe(AUDIO_ERRNO.AGAIN)

  ringA.unpin()
  await waitUntil(() => stateOfA() === AudioSlotState.FREE)
  expect(samplesOf(ringA)).not.toContain(0.25)
  expect(await openSlotThroughPort(grantA, 0, AudioDirection.CAPTURE, 1)).toBe(
    AudioOpenStatus.READY,
  )
  expect(ringA.pin(1, () => {})).toEqual({ ok: false, errno: AUDIO_ERRNO.BADF })
  expect(ringA.pin(2, () => {})).toEqual({ ok: true })
  harness.renderQuantum([microphoneInput(0.5)])
  expect(readPinned(ringA, 256)).toEqual({ count: 128, samples: Array(128).fill(0.5) })
  ringA.unpin()
  await harness.owner.dispose()
})

test("a microphone unplugged while a recording is being opened fails that open", async () => {
  const { harness, unplug } = unpluggableMicrophones()
  const grant = harness.owner.grant({ capture: true })
  harness.setHoldWorkletReplies(true)
  const opening = openSlotThroughPort(grant, 0, AudioDirection.CAPTURE, 1)
  await waitUntil(() => harness.pendingWorkletReplyCount() === 1)
  unplug(0)
  harness.setHoldWorkletReplies(false)
  harness.flushNextWorkletReply()
  expect(await opening).toBe(AUDIO_ERRNO.NODEV)
  await harness.owner.dispose()
})
