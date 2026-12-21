import assert from "node:assert/strict"
import { once } from "node:events"
import { Worker } from "node:worker_threads"
import {
  bytes,
  createRuntime,
  declareSharedMemoryPlatform,
  runtimeAvailability,
  RuntimeAvailabilityState,
} from "../../index.js"
import { claimAudioGrant } from "../../browser/audio/owner.js"
import { claimMediaGrant } from "../../browser/media/owner.js"
import { MediaMessageType } from "../../browser/media/protocol.js"
import { pageSharedMemoryLedger } from "../../memory/reservations.js"
import { kernelWorkerClass } from "./runtime-kernel-worker.js"
import { collectGarbage } from "../collect-garbage.js"
import {
  createFakeCodecController,
  createInProcessMediaHost,
  flushMicrotasks,
} from "../helpers/media-harness.js"

const sharedMemory = declareSharedMemoryPlatform({
  kind: "bounded",
  budgetBytes: bytes(64 * 1024 * 1024),
  counts: { fixedBuffer: true, sharedMemory: true, privateMemory: false },
})
const options = { sharedMemory, filesystem: { storage: "memory" } } as const

async function exerciseGrants() {
  const runtime = createRuntime(options)
  const snapshot = () => runtime.sharedMemory.snapshot()
  const baseline = snapshot().reservedBytes
  const audio = await runtime.audio()
  const media = await runtime.media()
  const audioSession = audio.createAudioSession({ playback: true })
  const mediaSession = media.createMediaSession()
  assert.equal(snapshot().reservedBytes, baseline)
  for (let cycle = 1; cycle <= 3; cycle++) {
    const grants = [
      audio.grant({ playback: true }),
      audioSession.mintGrant(cycle),
      media.grant(),
      mediaSession.grant(),
    ]
    assert.ok(snapshot().reservedBytes > baseline)
    for (const grant of grants) grant.dispose()
    await Promise.all(grants.map((grant) => grant.retired()))
    assert.equal(snapshot().reservedBytes, baseline)
    assert.equal(snapshot().debtBytes, 0)
  }
  audioSession.mintGrant(4)
  mediaSession.grant()
  await runtime.dispose()
  return baseline
}

async function unused() {
  const baseline = await exerciseGrants()
  const ledger = pageSharedMemoryLedger(sharedMemory)
  await collectGarbage(() => ledger.snapshot().reservedBytes === 0)
  assert.equal(ledger.snapshot().reservedBytes, 0)
  assert.equal(ledger.snapshot().debtBytes, 0)
  const successor = createRuntime(options)
  assert.equal(successor.sharedMemory.snapshot().reservedBytes, baseline)
  assert.equal(successor.sharedMemory.snapshot().debtBytes, 0)
  await successor.dispose()
}

async function posted() {
  const runtime = createRuntime(options)
  const reserved = () => runtime.sharedMemory.snapshot().reservedBytes
  const baseline = reserved()
  const audio = (await runtime.audio()).createAudioSession({ playback: true })
  const media = (await runtime.media()).createMediaSession()
  const a = claimAudioGrant(audio.mintGrant(1))
  const m = claimMediaGrant(media.grant())
  const total = reserved()
  const worker = new Worker(new URL("./grant-holder.ts", import.meta.url))
  try {
    const received = once(worker, "message")
    worker.postMessage([a.connection.slots[0]!.buffer, m.connection.shared.downloadArena])
    const expected = [
      a.connection.slots[0]!.buffer.byteLength,
      m.connection.shared.downloadArena.byteLength,
    ]
    assert.deepEqual(await received, [expected])
    audio.dispose()
    media.dispose()
    await Promise.all([a.retired(), m.retired()])
    a.connection.port.close()
    m.connection.port.close()
    await collectGarbage()
    const held = once(worker, "message")
    worker.postMessage(null)
    assert.deepEqual(await held, [expected])
    assert.equal(reserved(), total)
  } finally {
    await worker.terminate()
  }
  a.settleCharges({ everPosted: true, guestProven: true })
  m.settleGuestStop({ everPosted: true, guestProven: true, exposed: false })
  assert.equal(reserved(), baseline)
  await runtime.dispose()
}

async function crash() {
  const host = createInProcessMediaHost({ env: createFakeCodecController().env, bounded: true })
  const Kernel = kernelWorkerClass()
  const runtime = createRuntime({
    ...options,
    workers: {
      fs: () => new Kernel() as unknown as globalThis.Worker,
      media: () => host.workerFactory() as unknown as globalThis.Worker,
    },
  })
  const media = await runtime.media()
  const baseline = runtime.sharedMemory.snapshot().reservedBytes
  async function loseReader() {
    const grant = claimMediaGrant(media.grant())
    const charged = runtime.sharedMemory.snapshot().reservedBytes - baseline
    grant.connection.port.postMessage({
      type: MediaMessageType.OPEN,
      id: grant.connection.shared.id,
    })
    await flushMicrotasks(6)
    host.simulateCrashHoldingReader()
    await grant.retired()
    assert.equal(grant.serviceProven(), false)
    grant.connection.port.close()
    return charged
  }
  const charged = await loseReader()
  await assert.rejects(runtime.dispose(), /Media/i)
  await collectGarbage()
  assert.ok(runtime.sharedMemory.snapshot().debtBytes >= charged && charged > 0)
  assert.equal(runtimeAvailability().state, RuntimeAvailabilityState.Unavailable)
}

switch (process.argv[2] ?? "") {
  case "unused":
    await unused()
    break
  case "posted":
    await posted()
    break
  case "crash":
    await crash()
    break
  default:
    throw new Error("Missing grant scenario")
}
