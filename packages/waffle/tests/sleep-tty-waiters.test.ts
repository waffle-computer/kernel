import { expect, test } from "bun:test"
import { EAGAIN, EBADF, EINTR, EIO } from "../core/control/errno.js"
import { SleepWaitKind } from "../core/control/sleep.js"
import { controlStore } from "../proc/control.js"
import { directoryState } from "../proc/directory.js"
import { isTtyCallerSignalIgnoredOrBlocked } from "../proc/owner/tty/guest.js"
import { createWorkerProcessTransport } from "../proc/owner/worker-transport.js"
import { encodeJobStop, SIGNAL_BLOCKED, SignalDisposition } from "../proc/signals.js"
import type { TtyCaller } from "../proc/tty/caller.js"
import { TtyController, type TtyOpResult, type TtyParkContext } from "../proc/tty/controller.js"
import {
  allocateTtyTable,
  createDefaultTermios,
  encodeTermios,
  TermiosCC,
  TermiosLFlag,
  TERMIOS_BYTES,
  TtyFlushSelector,
  TtyIoctl,
  TtyTableView,
} from "../proc/tty/table.js"
import { Signal } from "../proc/types.js"

const MS = 1_000_000n
const SLEEP = 42
const SIZE = 4
const EMPTY = new Uint8Array()
const enc = new TextEncoder()

function processRow(pid: number) {
  const handle = createWorkerProcessTransport({ capacity: 2, pid })
  const caller: TtyCaller = {
    imageKey: pid,
    holder: pid,
    pid,
    logicalPid: pid,
    pgid: pid,
    sid: pid,
    uid: 1000,
    gid: 1000,
  }
  return { handle, caller, signals: directoryState(handle).signals }
}

function terminal() {
  const { handle, caller, signals } = processRow(100)
  const table = allocateTtyTable()
  const view = new TtyTableView(table)
  const wakes: number[] = []
  const sent: number[] = []
  const deliveries: TtyOpResult[] = []
  let now = 0n
  let orphan = false
  let timer: { due: bigint; fire(): void } | undefined
  const tty = new TtyController(table, {
    nowNs: () => now,
    setTimeout(fire, ms) {
      timer = { due: now + BigInt(ms) * MS, fire }
      return timer as unknown as ReturnType<typeof setTimeout>
    },
    clearTimeout() {
      timer = undefined
    },
    hasLiveGroupInSession: () => true,
    isSigttouIgnoredOrBlocked: () => true,
    isSigttinIgnoredOrBlocked: (live) =>
      isTtyCallerSignalIgnoredOrBlocked(live, Signal.SIGTTIN, () => directoryState(handle)),
    isOrphanedProcessGroup: () => orphan,
    signalSessionLeader() {},
    signalGroup(_sid, _pgid, signal, live) {
      sent.push(signal)
      if (!live) controlStore(signals.jobStop, 0, encodeJobStop(signal, 1))
      return { callerHandled: live !== undefined, callerStopped: !live }
    },
  })
  function open() {
    const master = tty.openPtmx(caller, 0)
    tty.ioctl(caller, master.endpointId, TtyIoctl.TIOCSPTLCK, 0, EMPTY)
    return { master, slave: tty.openPeerByMaster(caller, master.endpointId, 0) }
  }
  const { master, slave } = open()
  const readWait = { kind: SleepWaitKind.READ, ...slave, maxBytes: SIZE }
  const park: TtyParkContext = {
    onPark() {},
    tryClaim: () => true,
    complete(result, payload) {
      deliveries.push({ kind: "done", result, ...(payload && { payload }) })
    },
  }
  function read(sleepId?: number, block = false, nonblocking = false) {
    const wake = sleepId === undefined ? undefined : { sleepId, nonblocking }
    return tty.read(
      caller,
      slave.endpointId,
      SIZE,
      nonblocking,
      block ? park : undefined,
      false,
      wake,
    )
  }
  function raw(min: number, time: number) {
    const settings = createDefaultTermios()
    settings.lflag &= ~(TermiosLFlag.ICANON | TermiosLFlag.ECHO)
    settings.cc[TermiosCC.VMIN] = min
    settings.cc[TermiosCC.VTIME] = time
    const body = new Uint8Array(TERMIOS_BYTES)
    encodeTermios(settings, body)
    tty.ioctl(caller, master.endpointId, TtyIoctl.TCSETS, 0, body)
  }
  function arm(id = SLEEP) {
    tty.armSleep(id, handle, caller.holder, readWait, (key) => wakes.push(key))
    tty.cancelImageWaiters(caller.imageKey)
    tty.pruneCancelledWaiters()
  }
  function at(ms: number) {
    now = BigInt(ms) * MS
    if (!timer || timer.due > now) return
    const stale = timer
    timer = undefined
    stale.fire()
  }
  return {
    tty,
    caller,
    handle,
    signals,
    open,
    master,
    slave,
    view,
    readWait,
    arm,
    read,
    raw,
    park,
    deliveries,
    wakes,
    sent,
    at,
    due: () => timer?.due,
    orphan: () => {
      orphan = true
    },
    background: () => tty.ioctl(caller, slave.endpointId, TtyIoctl.TIOCSPGRP, 101, EMPTY),
    write: (text: string, id = master.endpointId) => tty.write(caller, id, enc.encode(text), false),
    hangup: () => tty.closeHold(caller.holder, master.endpointId),
    flush: () =>
      tty.ioctl(caller, master.endpointId, TtyIoctl.TCFLSH, TtyFlushSelector.TCIFLUSH, EMPTY),
  }
}

function compare() {
  const live = terminal()
  const asleep = terminal()
  expect(live.read(undefined, true)).toEqual({ kind: "parked" })
  asleep.arm()
  return { live, asleep, both: [live, asleep] }
}

test("the original interbyte timer spans a wake probe and a second park", () => {
  const { live, asleep, both } = compare()
  for (const t of both) t.raw(SIZE, 5)
  expect(asleep.wakes).toEqual([])
  for (const t of both) {
    t.at(100)
    t.write("a")
  }
  expect(asleep.wakes).toEqual([SLEEP])
  for (const t of both) {
    t.at(400)
    t.write("b")
    t.at(610)
    t.write("out", t.slave.endpointId)
  }
  expect(asleep.read(SLEEP)).toEqual({ kind: "done", result: -EAGAIN })
  expect(asleep.view.readSlot(asleep.slave.slot).slave.nbytes).toBe(2)
  for (const t of both) {
    t.at(700)
    t.write("c")
    t.at(800)
  }
  expect(asleep.read(SLEEP, true)).toEqual({ kind: "parked" })
  expect(asleep.due()).toBe(live.due())
  expect(asleep.due()).toBe(1200n * MS)
  for (const t of both) {
    t.at(1199)
    expect(t.deliveries).toEqual([])
    t.at(1200)
    expect(t.deliveries).toEqual([{ kind: "done", result: 3, payload: enc.encode("abc") }])
  }
  expect(asleep.wakes).toEqual([SLEEP])
})

test("only input moves the deadline of a read that wakes", () => {
  for (const input of ["", "b"]) {
    const { live, asleep, both } = compare()
    for (const t of both) {
      t.raw(SIZE, 5)
      t.at(100)
      t.write("a")
      t.at(400)
      if (input) t.write(input)
      t.write("out", t.slave.endpointId)
    }
    expect(asleep.read(SLEEP, true)).toEqual({ kind: "parked" })
    expect(asleep.due()).toBe(live.due())
    expect(asleep.due()).toBe((input ? 900n : 600n) * MS)
  }
})

test("changing VTIME and flushing input invalidate the old deadlines on both paths", () => {
  const { live, asleep, both } = compare()
  for (const t of both) {
    t.raw(0, 3)
    t.at(100)
    t.raw(SIZE, 4)
    t.write("a")
    t.at(240)
    t.flush()
  }
  expect(asleep.wakes).toEqual([SLEEP])
  for (const t of both) t.at(500)
  // The byte typed at 100 would have ended the read by now.
  expect(live.deliveries).toEqual([])
  expect(asleep.read(SLEEP)).toEqual({ kind: "done", result: -EAGAIN })
  for (const t of both) {
    t.write("b")
    t.at(899)
  }
  expect(asleep.read(SLEEP)).toEqual({ kind: "done", result: -EAGAIN })
  for (const t of both) t.at(900)
  expect(asleep.read(SLEEP)).toEqual(live.deliveries[0]!)
})

test("an empty VMIN zero timed read expires during restoration", () => {
  const { live, asleep, both } = compare()
  for (const t of both) {
    t.at(20)
    t.raw(0, 5)
    t.at(520)
  }
  expect(asleep.wakes).toEqual([SLEEP])
  expect(asleep.read(SLEEP)).toEqual(live.deliveries[0]!)
  expect(live.deliveries[0]).toMatchObject({ result: 0 })
})

for (const partial of ["", "ab"]) {
  test(`master close preserves the parked result with ${partial.length} queued bytes`, () => {
    const { live, asleep, both } = compare()
    for (const t of both) {
      t.raw(SIZE, 0)
      t.write(partial)
      t.hangup()
      expect(t.view.readSlot(t.slave.slot).slave.nbytes).toBe(0)
    }
    expect(asleep.wakes).toEqual([SLEEP])
    expect(asleep.read(SLEEP)).toEqual(live.deliveries[0]!)
    expect(live.deliveries[0]).toMatchObject({ result: partial.length || -EIO })
    expect(asleep.read()).toMatchObject({ result: 0 })
    expect(() => asleep.read(SLEEP)).toThrow(expect.objectContaining({ errno: EBADF }))
  })
}

test("two sleeping shells wake once, and only one can take the same record", () => {
  const t = terminal()
  const other = processRow(101)
  const slave = t.tty.openSlaveBySlot(other.caller, t.slave.slot, t.slave.generation, 0)
  t.arm()
  const second = SLEEP + 1
  t.tty.armSleep(second, other.handle, other.caller.holder, t.readWait, (id) => t.wakes.push(id))
  t.tty.cancelImageWaiters(other.caller.imageKey)
  t.write("a\n")
  expect(t.wakes).toEqual([SLEEP, second])
  expect(t.read(SLEEP)).toMatchObject({ result: 2, payload: enc.encode("a\n") })
  const retry = { sleepId: second, nonblocking: false }
  expect(
    t.tty.read(other.caller, slave.endpointId, SIZE, false, undefined, false, retry),
  ).toMatchObject({ result: -EAGAIN })
  t.hangup()
  expect(
    t.tty.read(other.caller, slave.endpointId, SIZE, false, undefined, false, retry),
  ).toMatchObject({ result: -EIO })
  expect(t.wakes).toEqual([SLEEP, second])
})

test("polling multiple slaves stays asleep for empty raw input and retires all sibling watches", () => {
  const t = terminal()
  const second = t.open()
  const other = processRow(101)
  t.tty.openSlaveBySlot(other.caller, t.slave.slot, t.slave.generation, 0)
  const poll = { kind: SleepWaitKind.POLL, endpoints: [t.slave, second.slave, t.slave] }
  const pollId = SLEEP + 1
  t.tty.armSleep(pollId, t.handle, t.caller.holder, poll, (key) => {
    t.wakes.push(key)
    t.tty.wakeSleep(pollId)
    t.write("x\n", second.master.endpointId)
  })
  t.tty.armSleep(SLEEP, other.handle, other.caller.holder, t.readWait, (id) => t.wakes.push(id))
  t.raw(0, 0)
  expect(t.wakes).toEqual([SLEEP])
  expect(
    t.tty.read(other.caller, t.slave.endpointId, SIZE, false, undefined, false, {
      sleepId: SLEEP,
      nonblocking: false,
    }),
  ).toMatchObject({ result: 0 })
  t.write("a")
  t.hangup()
  expect(t.wakes).toEqual([SLEEP, pollId])
  expect(t.tty.parkedWaiterCount).toBe(0)
})

test("the live OFD may become nonblocking while waking", () => {
  const t = terminal()
  t.arm()
  t.raw(SIZE, 5)
  t.write("x")
  expect(t.read(SLEEP, false, true)).toMatchObject({ result: 1, payload: enc.encode("x") })
  expect(t.tty.parkedWaiterCount).toBe(0)
})

test("default SIGTTIN stops the sleeping reader in place until continued in the foreground", () => {
  const t = terminal()
  t.arm()
  t.background()
  t.write("x\n")
  expect(t.sent).toEqual([Signal.SIGTTIN])
  expect(t.wakes).toEqual([])
  t.tty.ioctl(t.caller, t.slave.endpointId, TtyIoctl.TIOCSPGRP, t.caller.pgid, EMPTY)
  controlStore(t.signals.jobStop, 0, 0)
  t.tty.onProcessContinued(t.caller.pid, new Set())
  expect(t.wakes).toEqual([SLEEP])
  expect(t.read(SLEEP)).toMatchObject({ result: 2 })
})

test("a caught SIGTTIN is sent only by the resumed read", () => {
  const t = terminal()
  controlStore(t.signals.signalState, Signal.SIGTTIN, SignalDisposition.HANDLE)
  t.arm()
  t.background()
  expect(t.wakes).toEqual([SLEEP])
  expect(t.sent).toEqual([])
  expect(() => t.read(SLEEP)).toThrow(expect.objectContaining({ errno: EINTR }))
  expect(t.sent).toEqual([Signal.SIGTTIN])
})

test("blocked, ignored, or orphaned background reads wake without delivering SIGTTIN", () => {
  for (const disposition of [SIGNAL_BLOCKED, SignalDisposition.IGNORE, SignalDisposition.DEFAULT]) {
    const t = terminal()
    if (disposition === SignalDisposition.DEFAULT) t.orphan()
    controlStore(t.signals.signalState, Signal.SIGTTIN, disposition)
    t.arm()
    t.background()
    expect(t.wakes).toEqual([SLEEP])
    expect(() => t.read(SLEEP)).toThrow(expect.objectContaining({ errno: EIO }))
    expect(t.tty.parkedWaiterCount).toBe(0)
    expect(t.sent).toEqual([])
  }
})

test("admission checks the held endpoint, generation, readiness, job and mode", () => {
  const t = terminal()
  const { tty, readWait, handle, caller } = t
  const can = () => tty.canSleep(caller.holder, readWait, handle)
  expect(can()).toBe(true)
  expect(tty.canSleep(caller.holder + 1, readWait, handle)).toBe(false)
  expect(
    tty.canSleep(caller.holder, { ...readWait, generation: readWait.generation + 1 }, handle),
  ).toBe(false)
  expect(
    tty.canSleep(caller.holder, { ...readWait, endpointId: t.master.endpointId }, handle),
  ).toBe(false)
  expect(tty.canSleep(caller.holder, { kind: SleepWaitKind.POLL, endpoints: [] }, handle)).toBe(
    false,
  )
  t.raw(4, 2)
  expect(can()).toBe(false)
  t.raw(4, 0)
  t.write("x")
  expect(can()).toBe(true)
  expect(tty.canSleep(caller.holder, { ...readWait, maxBytes: 1 }, handle)).toBe(false)
  t.background()
  expect(can()).toBe(false)
  expect(t.sent).toEqual([])
})

test("a poll grant moves all endpoint holds once, including a second pair and repeated opens", () => {
  const t = terminal()
  const second = t.open()
  const { tty, caller, handle, slave } = t
  tty.openSlaveBySlot(caller, slave.slot, slave.generation, 0)
  const restored = { ...caller, holder: 200, imageKey: 200 }
  tty.armSleep(
    SLEEP,
    handle,
    caller.holder,
    { kind: SleepWaitKind.POLL, endpoints: [slave] },
    (id) => t.wakes.push(id),
  )
  t.hangup()
  expect(t.wakes).toEqual([SLEEP])
  expect(() => tty.adoptSleep(SLEEP + 1, caller.holder, restored.holder)).toThrow()
  tty.adoptSleep(SLEEP, caller.holder, restored.holder)
  expect(() => tty.adoptSleep(SLEEP, restored.holder, 300)).toThrow()
  tty.releaseHolds(caller.holder)
  tty.closeHold(restored.holder, slave.endpointId)
  expect(tty.describeHeld(restored, slave.endpointId)).toEqual(slave)
  expect(tty.describeHeld(restored, second.slave.endpointId)).toEqual(second.slave)
  tty.releaseHolds(restored.holder)
  expect(tty.liveCount).toBe(0)
})

test("signal and kill remove the exact sleep without touching a newer subscription", () => {
  const t = terminal()
  t.arm()
  t.tty.cancelSleep(SLEEP)
  t.write("x")
  expect(t.wakes).toEqual([])
  t.arm(SLEEP + 1)
  t.tty.cancelSleep(SLEEP)
  t.tty.wakeSleep(SLEEP)
  t.write("\n")
  expect(t.wakes).toEqual([SLEEP + 1])
  expect(() => t.read(SLEEP)).toThrow(expect.objectContaining({ errno: EBADF }))
  expect(() => t.read(0)).toThrow(expect.objectContaining({ errno: EBADF }))
  expect(t.read(SLEEP + 1)).toMatchObject({ result: 2 })
})

test("lost parked claim cannot deliver SIGTTIN before the winning wake probe", () => {
  const t = terminal()
  controlStore(t.signals.signalState, Signal.SIGTTIN, SignalDisposition.HANDLE)
  const losing = { ...t.park, tryClaim: () => false }
  const op = t.tty.read(t.caller, t.slave.endpointId, SIZE, false, losing, false, {
    nonblocking: false,
  })
  expect(op.kind).toBe("parked")
  t.background()
  expect(t.sent).toEqual([])
  expect(t.deliveries).toEqual([])
  expect(() => t.read(0)).toThrow(expect.objectContaining({ errno: EINTR }))
  expect(t.sent).toEqual([Signal.SIGTTIN])
})

test("capture races with EOF and cancellation during a wake never skips the next reader", () => {
  const t = terminal()
  t.write("\x04")
  t.arm()
  expect(t.wakes).toEqual([SLEEP])
  expect(t.read(SLEEP)).toMatchObject({ result: 0 })
  t.tty.armSleep(SLEEP + 1, t.handle, t.caller.holder, t.readWait, (id) => {
    t.wakes.push(id)
    t.tty.cancelSleep(id)
  })
  const other = processRow(101)
  t.tty.openSlaveBySlot(other.caller, t.slave.slot, t.slave.generation, 0)
  t.tty.armSleep(SLEEP + 2, other.handle, other.caller.holder, t.readWait, (id) => t.wakes.push(id))
  t.write("z\n")
  expect(t.wakes).toEqual([SLEEP, SLEEP + 1, SLEEP + 2])
  t.tty.releaseHolds(other.caller.holder)
  expect(t.tty.parkedWaiterCount).toBe(0)
})
