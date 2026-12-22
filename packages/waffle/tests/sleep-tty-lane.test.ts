import { expect, test } from "bun:test"
import { EAGAIN, EBADF, EINVAL } from "../core/control/errno.js"
import { SleepWaitKind } from "../core/control/sleep.js"
import { decodeOwnerRequestFrame, OwnerRequestKind } from "../proc/owner/request-codec.js"
import { createTtyParkContext } from "../proc/owner/stop.js"
import { buildOwnerTtyCaller, serveGuestTtyRequest } from "../proc/owner/tty/guest.js"
import { TtyController } from "../proc/tty/controller.js"
import { callerSignalClaim } from "../proc/tty/caller.js"
import { SignalClaim } from "../proc/signals.js"
import {
  createOwnerTtyTransport,
  encodeOwnerTtyRead,
  encodeOwnerTtyWrite,
  TtyWait,
} from "../proc/tty/endpoint.js"
import {
  createDefaultTermios,
  encodeTermios,
  TermiosCC,
  TermiosLFlag,
  TERMIOS_BYTES,
  TtyIoctl,
  TtyTableView,
} from "../proc/tty/table.js"
import { makeS2a2OwnerEnv } from "./fixtures/s2a2-harness.js"

const RESTORED_KEY = 12
const SLEEP_ID = 9
const MAX_BYTES = 4
const EMPTY = new Uint8Array()
const DATA = new TextEncoder().encode("ab")

function laneFixture() {
  const { image: source, guestLane } = makeS2a2OwnerEnv()
  const ttys = new TtyController(source.root.ttyTable)
  const image = { ...source, root: { ...source.root, ttys } }
  let active = image
  const caller = buildOwnerTtyCaller(image, true)
  const master = ttys.openPtmx(caller, 0)
  ttys.ioctl(caller, master.endpointId, TtyIoctl.TIOCSPTLCK, 0, EMPTY)
  const slave = ttys.openPeerByMaster(caller, master.endpointId, 0)
  const wait = { kind: SleepWaitKind.READ, maxBytes: MAX_BYTES, ...slave }
  const wakes: number[] = []
  const interruptible: boolean[] = []
  function submit(body: Uint8Array) {
    const id = guestLane.publish(body)
    const claim = image.lane.claim()
    if (!claim || "errno" in claim) throw new Error("the owner did not claim the request")
    const frame = decodeOwnerRequestFrame(claim.body, claim.length)
    if (frame.kind !== OwnerRequestKind.TTY_READ && frame.kind !== OwnerRequestKind.TTY_IOCTL)
      throw new Error("unexpected owner request")
    const answer = serveGuestTtyRequest(active, frame, true, () =>
      createTtyParkContext(
        active,
        image.lane,
        id,
        () => true,
        () => false,
      ),
    )
    if (!answer.parked) image.lane.complete(id, answer.result, answer.replyPayload)
    return id
  }
  const transport = createOwnerTtyTransport(
    new TtyTableView(image.root.ttyTable),
    (body, cancel) => {
      interruptible.push(cancel)
      const id = submit(body)
      const result = guestLane.result(id)
      if (result === undefined) throw new Error("the probe parked")
      return { result, payload: guestLane.reply(id) }
    },
    () => {
      throw new Error("a relayed descriptor allocated a fresh flags cell")
    },
  )
  const relay = transport.wrapRelayedEndpoint(slave, 77)
  function start() {
    const id = submit(
      encodeOwnerTtyRead(slave.endpointId, MAX_BYTES, TtyWait.BLOCK, false, false, {
        nonblocking: false,
      }),
    )
    expect(image.lane.isParked(id)).toBe(true)
    return id
  }
  function raw() {
    const settings = createDefaultTermios()
    settings.lflag &= ~(TermiosLFlag.ICANON | TermiosLFlag.ECHO)
    settings.cc[TermiosCC.VMIN] = MAX_BYTES
    const bytes = new Uint8Array(TERMIOS_BYTES)
    encodeTermios(settings, bytes)
    ttys.ioctl(caller, slave.endpointId, TtyIoctl.TCSETS, 0, bytes)
  }
  function arm() {
    ttys.armSleep(SLEEP_ID, image.handle, image.holder, wait, (id) => wakes.push(id))
    ttys.cancelImageWaiters(image.key)
  }
  function adopt() {
    ttys.adoptSleep(SLEEP_ID, image.holder, RESTORED_KEY)
    active = { ...image, key: RESTORED_KEY, holder: RESTORED_KEY }
    expect(callerSignalClaim(buildOwnerTtyCaller(active, true))).toBe(SignalClaim.MAIN)
    expect(() => ttys.describeHeld(caller, slave.endpointId)).toThrow(
      expect.objectContaining({ errno: EBADF }),
    )
    ttys.retireImage(image.key)
    expect(ttys.describeHeld(buildOwnerTtyCaller(active, true), slave.endpointId)).toEqual(slave)
  }
  return {
    adopt,
    relay,
    image,
    ttys,
    guestLane,
    slave,
    wait,
    submit,
    start,
    arm,
    wakes,
    interruptible,
    raw,
    write: () => ttys.write(buildOwnerTtyCaller(active, true), master.endpointId, DATA, false),
    hangup: () => ttys.closeHold(active.holder, master.endpointId),
  }
}

test("the owner wins the lane claim before it takes bytes and cancellation cannot steal the reply", () => {
  const t = laneFixture()
  t.raw()
  const id = t.start()
  t.write()
  t.write()
  expect(t.guestLane.cancelParked(id)).toBe(false)
  expect(t.guestLane.result(id)).toBe(MAX_BYTES)
  expect(t.guestLane.reply(id)).toEqual(new TextEncoder().encode("abab"))
  expect(t.relay.readiness().nbytes).toBe(0)
})

test("a parked withdrawal preserves partial bytes even if close races a refused capture", () => {
  const t = laneFixture()
  t.raw()
  const id = t.start()
  t.write()
  expect(t.guestLane.cancelParked(id)).toBe(true)
  t.hangup()
  expect(t.guestLane.result(id)).toBeUndefined()
  expect(t.ttys.canSleep(t.image.holder, t.wait, t.image.handle)).toBe(false)
  const bytes = new Uint8Array(MAX_BYTES)
  expect(t.relay.readWakeProbe([bytes], 0, false)).toBe(2)
  expect(bytes.slice(0, 2)).toEqual(DATA)
  expect(t.relay.readWakeProbe([bytes], 0, false)).toBe(-EBADF)
})

test("a relayed wake probes on the replacement main image without allocating flags or parking", () => {
  const t = laneFixture()
  t.raw()
  expect(t.relay.canSleepRead()).toBe(true)
  expect(t.relay.kernelEndpoint.ttyFlags).toBeUndefined()
  expect(t.guestLane.cancelParked(t.start())).toBe(true)
  t.ttys.pruneCancelledWaiters()
  expect(t.ttys.canSleep(t.image.holder, t.wait, t.image.handle)).toBe(true)
  t.arm()
  t.write()
  expect(t.wakes).toEqual([])
  t.ttys.wakeSleep(SLEEP_ID)
  t.adopt()
  const bytes = new Uint8Array(MAX_BYTES)
  expect(t.relay.readWakeProbe([bytes], SLEEP_ID, false)).toBe(-EAGAIN)
  expect(t.interruptible.at(-1)).toBe(false)
  expect(t.relay.readiness().nbytes).toBe(2)
  expect(t.relay.readWakeProbe([bytes], SLEEP_ID, true)).toBe(2)
  expect(bytes.slice(0, 2)).toEqual(DATA)
  expect(t.wakes).toEqual([])
})

test("a signal wake followed by a new BLOCK preserves the original stop and hangup semantics", () => {
  const t = laneFixture()
  t.raw()
  expect(t.guestLane.cancelParked(t.start())).toBe(true)
  t.arm()
  t.ttys.wakeSleep(SLEEP_ID)
  t.adopt()
  const bytes = new Uint8Array(MAX_BYTES)
  expect(t.relay.readWakeProbe([bytes], SLEEP_ID, false)).toBe(-EAGAIN)
  const frame = encodeOwnerTtyRead(t.slave.endpointId, MAX_BYTES, TtyWait.BLOCK, false, false, {
    sleepId: SLEEP_ID,
    nonblocking: false,
  })
  const id = t.submit(frame)
  expect(t.image.lane.isParked(id)).toBe(true)
  t.write()
  expect(t.guestLane.cancelParked(id)).toBe(true)
  t.ttys.pruneCancelledWaiters(RESTORED_KEY)
  const retry = t.submit(frame)
  t.hangup()
  expect(t.guestLane.result(retry)).toBe(2)
  expect(t.guestLane.reply(retry)).toEqual(DATA)
  expect(t.wakes).toEqual([])
})

test("a wake probe is read-only and its identity may not be truncated", () => {
  const probe = encodeOwnerTtyRead(1, 2, TtyWait.WAKE_PROBE, false, false, {
    sleepId: SLEEP_ID,
    nonblocking: true,
  })
  const malformed = expect.objectContaining({ errno: EINVAL })
  expect(() => decodeOwnerRequestFrame(probe.slice(0, -1))).toThrow(malformed)
  expect(() => decodeOwnerRequestFrame(encodeOwnerTtyWrite(1, DATA, TtyWait.WAKE_PROBE))).toThrow(
    malformed,
  )
})
