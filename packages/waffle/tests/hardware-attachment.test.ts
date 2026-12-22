import { afterEach, expect, test } from "bun:test"
import { createAudioOwner } from "../browser/audio/owner.js"
import { AudioRevocationCell } from "../browser/audio/protocol.js"
import { GrantRevocation } from "../browser/display/protocol.js"
import { createMediaOwner } from "../browser/media/owner.js"
import {
  DetachWitness,
  ThreadAttachmentEpoch,
  type PostedAttachments,
} from "../browser/process-broker/threads/attachments.js"
import {
  exposeHardware,
  hardwareAttachment,
} from "../browser/process-broker/threads/hardware-attachment.js"
import { MAIN_THREAD } from "../browser/process-broker/threads/main-revocation.js"
import { SharedMemoryLedger, bytes, declareSharedMemoryPlatform } from "../memory/reservations.js"
import { FakeFinalizer } from "./fixtures/fake-finalizer.js"

const SIBLING = { tid: 2 }
const REFUSED = { tid: 3 }
const cleanup: (() => void | Promise<void>)[] = []
const errors: unknown[] = []
const report = (error: unknown) => errors.push(error)

afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!()
  expect(errors.splice(0)).toEqual([])
})

function grants() {
  const platform = declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(32 * 1024 ** 2),
    counts: { fixedBuffer: true, sharedMemory: true, privateMemory: false },
  })
  const finalizer = new FakeFinalizer()
  const reservations = new SharedMemoryLedger(platform, undefined, finalizer.factory).openRuntime(
    platform,
  )
  const mixer = createAudioOwner({ reservations })
  const codecs = createMediaOwner(() => {}, { reservations })
  cleanup.push(
    () => mixer.dispose(),
    () => codecs.dispose(),
  )
  const audio = mixer.grant({ playback: true })
  const media = codecs.media.grant()
  const total = reservations.snapshot().reservedBytes
  expect(total).toBeGreaterThan(0)
  return { audio, media, reservations, total, finalizer }
}

function attach(epoch: ThreadAttachmentEpoch, thread: { tid: number }): PostedAttachments {
  const posted = epoch.attach(thread)
  cleanup.push(
    () => posted.audio?.port.close(),
    () => posted.media?.port.close(),
  )
  return posted
}

test("a refused main attach refunds both grants, including an unclaimed initial port", async () => {
  const { audio, media, reservations } = grants()
  const failure = new Error("refused media port")
  const epoch = new ThreadAttachmentEpoch(
    1,
    [
      hardwareAttachment(audio, report),
      hardwareAttachment(
        {
          ...media,
          attachThread() {
            throw failure
          },
        },
        report,
      ),
    ],
    report,
  )
  expect(() => epoch.attach(MAIN_THREAD)).toThrow(failure)
  epoch.retire()
  expect(reservations.snapshot().reservedBytes).toBe(0)
  await Promise.all([audio.retired(), media.retired()])
  expect(reservations.snapshot().debtBytes).toBe(0)
})

test("a failed sibling cannot refund shared backing before the last Worker exits", async () => {
  const { audio, media, reservations, total } = grants()
  const epoch = new ThreadAttachmentEpoch(
    1,
    [hardwareAttachment(audio, report), hardwareAttachment(media, report)],
    report,
  )
  const main = attach(epoch, MAIN_THREAD)
  expect(main.audio?.port).toBe(audio.connection.port)
  expect(main.media?.port).toBe(media.connection.port)
  expect(main.media?.claimToken).toBe(media.connection.claimToken)
  expect(epoch.canEnd(MAIN_THREAD)).toBe(false)
  const sibling = attach(epoch, SIBLING)
  expect(epoch.canEnd(SIBLING)).toBe(false)
  expect(sibling.audio?.slots).toBe(audio.connection.slots)
  expect(sibling.media?.shared).toBe(media.connection.shared)
  expect(sibling.audio?.port).not.toBe(main.audio?.port)
  expect(sibling.media?.port).not.toBe(main.media?.port)
  expect(sibling.media?.claimToken).not.toBe(main.media?.claimToken)
  epoch.attach(REFUSED)
  epoch.detach(REFUSED, DetachWitness.UNPOSTED)
  await epoch.revoke(SIBLING)
  expect(new Int32Array(audio.connection.revocation)[AudioRevocationCell.FLAG]).toBe(
    AudioRevocationCell.LIVE,
  )
  expect(new Int32Array(media.connection.revocation)[GrantRevocation.flag]).not.toBe(
    GrantRevocation.revoked,
  )
  await epoch.revoke(MAIN_THREAD)
  epoch.detach(MAIN_THREAD, DetachWitness.STOPPED)
  epoch.retire()
  expect(reservations.snapshot().reservedBytes).toBe(total)
  epoch.detach(SIBLING, DetachWitness.STOPPED)
  await Promise.resolve()
  expect(reservations.snapshot()).toMatchObject({ reservedBytes: 0, debtBytes: 0 })
})

test("positive guest exits wait for service proof, even after exposed buffers were collected", async () => {
  const { audio, media, reservations, total, finalizer } = grants()
  const service = Promise.withResolvers<void>()
  const retired = () => service.promise
  const epoch = new ThreadAttachmentEpoch(
    1,
    [
      hardwareAttachment({ ...audio, retired }, report),
      hardwareAttachment({ ...media, retired }, report),
    ],
    report,
  )
  attach(epoch, MAIN_THREAD)
  exposeHardware({ audio, media })
  const revoked = epoch.revoke(MAIN_THREAD)
  epoch.retire()
  epoch.detach(MAIN_THREAD, DetachWitness.STOPPED)
  await Promise.all([audio.retired(), media.retired()])
  expect(finalizer.fireAll()).toBeGreaterThan(0)
  expect(reservations.snapshot().reservedBytes).toBe(total)
  service.resolve()
  await revoked
  expect(reservations.snapshot()).toMatchObject({ reservedBytes: 0, debtBytes: 0 })
})

test("unproven Workers leave permanent debt and settle each grant once", async () => {
  const { audio, media, reservations, total, finalizer } = grants()
  let settlements = 0
  const epoch = new ThreadAttachmentEpoch(
    1,
    [
      hardwareAttachment(
        {
          ...audio,
          settleCharges(outcome) {
            settlements++
            audio.settleCharges(outcome)
          },
        },
        report,
      ),
      hardwareAttachment(
        {
          ...media,
          settleGuestStop(outcome) {
            settlements++
            media.settleGuestStop(outcome)
          },
        },
        report,
      ),
    ],
    report,
  )
  attach(epoch, MAIN_THREAD)
  attach(epoch, SIBLING)
  await epoch.revoke(SIBLING)
  epoch.detach(SIBLING, DetachWitness.UNPROVEN)
  expect(reservations.snapshot().debtBytes).toBe(total)
  await epoch.revoke(MAIN_THREAD)
  epoch.detach(MAIN_THREAD, DetachWitness.UNPROVEN)
  epoch.retire()
  finalizer.fireAll()
  expect(settlements).toBe(2)
  expect(reservations.snapshot().debtBytes).toBe(total)
})
