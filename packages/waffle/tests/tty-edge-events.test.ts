import { describe, expect, test } from "bun:test"
import { EAGAIN } from "../core/control/errno.js"
import type { TtyCaller } from "../proc/tty/caller.js"
import { TtyController, type TtyParkContext } from "../proc/tty/controller.js"
import {
  allocateTtyTable,
  createDefaultTermios,
  encodeTermios,
  TERMIOS_BYTES,
  TermiosCC,
  TermiosLFlag,
  TermiosOFlag,
  TtyFlushSelector,
  TtyIoctl,
  TtyTableView,
} from "../proc/tty/table.js"

// An EPOLLET watch of a terminal is told when its input counter moves. So the counter has to move
// whenever bytes arrive, also when a blocked write refills the room a read just made, and it must
// not move for a read alone. tests/fixtures/tty-edge-events.c compares the same rule with Linux.
const CALLER: TtyCaller = {
  imageKey: 1,
  holder: 1,
  pid: 100,
  logicalPid: 100,
  pgid: 100,
  sid: 100,
  uid: 1000,
  gid: 1000,
}
const NONE = new Uint8Array(0)
/** More than a terminal holds either way, so the next write waits. */
const LARGE = new Uint8Array(200_000)
const MAX_READ = 65_536

const Step = {
  SMALL: "3 bytes",
  LARGE: "a large write",
  PART: "a read of 2",
  ALL: "a read of all",
  BLOCKED: "another reader waits",
  FLUSH: "a flush",
  WAIT: "epoll_wait",
} as const
type Step = (typeof Step)[keyof typeof Step]
const STEPS = Object.values(Step)

function rawTermios(min = 1, canonical = false): Uint8Array {
  const termios = createDefaultTermios()
  termios.lflag &= ~(TermiosLFlag.ICANON | TermiosLFlag.ECHO)
  if (canonical) termios.lflag |= TermiosLFlag.ICANON
  termios.cc[TermiosCC.VMIN] = min
  termios.oflag &= ~TermiosOFlag.OPOST
  const payload = new Uint8Array(TERMIOS_BYTES)
  encodeTermios(termios, payload)
  return payload
}
const RAW = rawTermios()
const CANON = rawTermios(1, true)

/** A raw terminal, read on one side and written on the other. */
function terminal(masterReads: boolean) {
  let notified = false
  const buffer = allocateTtyTable()
  const controller = new TtyController(buffer, {
    signalGroup: () => undefined,
    signalSessionLeader() {},
    hasLiveGroupInSession: () => true,
    isSigttouIgnoredOrBlocked: () => false,
    isSigttinIgnoredOrBlocked: () => false,
    isOrphanedProcessGroup: () => false,
    onSlotNotify: () => {
      notified = true
    },
  })
  const table = new TtyTableView(buffer)
  const master = controller.openPtmx(CALLER, 0)
  controller.ioctl(CALLER, master.endpointId, TtyIoctl.TIOCSPTLCK, 0, NONE)
  const slave = controller.openPeerByMaster(CALLER, master.endpointId, 0)
  controller.ioctl(CALLER, slave.endpointId, TtyIoctl.TCSETS, 0, RAW)
  const [reader, writer] = masterReads ? [master, slave] : [slave, master]

  let taken = 0
  const park = (onRead: boolean): TtyParkContext => ({
    onPark() {},
    tryClaim: () => true,
    complete: (result) => {
      if (onRead && result > 0) taken += result
    },
  })
  const look = () => {
    const slot = table.readSlot(master.slot)
    const side = masterReads ? slot.master : slot.slave
    const waiting = side.nbytes ?? 0
    return {
      readable: side.readable,
      writable: side.writable,
      outSeq: masterReads ? slot.masterOutSeq : slot.slaveOutSeq,
      seq: masterReads ? slot.masterInSeq : slot.slaveInSeq,
      /** Every byte that arrived so far. */
      arrived: taken + waiting,
      waiting,
    }
  }
  /** A blocking read that has to wait takes its bytes later, through `park`. */
  const read = (size: number, blocking = false) => {
    const { endpointId } = reader
    const result = controller.read(CALLER, endpointId, size, !blocking, park(true))
    if (result.kind === "done" && result.result !== -EAGAIN) taken += result.result
    return result.kind === "done" ? result.result : undefined
  }
  const write = (bytes: Uint8Array) =>
    void controller.write(CALLER, writer.endpointId, bytes, false, park(false))

  let last = look()
  notified = false
  let missed: string | undefined
  const wait = () => {
    const now = look()
    const expected = now.readable && now.arrived > last.arrived
    const event = now.readable && now.seq !== last.seq
    if (event !== expected) missed = `${expected ? "no" : "an extra"} event`
    if (expected && !notified) missed = "nobody was notified"
    last = now
    notified = false
  }
  const flush = () => {
    const selector = masterReads ? TtyFlushSelector.TCOFLUSH : TtyFlushSelector.TCIFLUSH
    const { waiting } = look()
    controller.ioctl(CALLER, slave.endpointId, TtyIoctl.TCFLSH, selector, NONE)
    taken += waiting
  }
  const steps: Record<Step, () => void> = {
    [Step.SMALL]: () => write(new Uint8Array(3)),
    [Step.LARGE]: () => write(LARGE),
    [Step.PART]: () => read(2),
    [Step.ALL]: () => read(MAX_READ),
    [Step.BLOCKED]: () => read(2, true),
    [Step.FLUSH]: flush,
    [Step.WAIT]: wait,
  }
  return {
    look,
    write,
    read,
    set: (settings = RAW, request: number = TtyIoctl.TCSETS) =>
      controller.ioctl(CALLER, slave.endpointId, request, 0, settings),
    edge() {
      const now = look()
      const changed = now.seq !== last.seq
      if (changed) expect(notified).toBe(true)
      last = now
      notified = false
      return now.readable && changed
    },
    run: (step: Step) => steps[step](),
    get notified() {
      return notified
    },
    get missed() {
      return missed
    },
  }
}

/** Every order of `length` steps, each ending in a wait. */
function* orders(length: number): Generator<readonly Step[]> {
  if (length === 0) {
    yield [Step.WAIT]
    return
  }
  for (const rest of orders(length - 1)) for (const step of STEPS) yield [step].concat(rest)
}

describe("edge-triggered events during reads, writes and flushes", () => {
  for (const masterReads of [false, true])
    test(`every order of 4 steps, reading the ${masterReads ? "master" : "slave"}`, () => {
      const wrong: string[] = []
      for (const order of orders(4)) {
        const one = terminal(masterReads)
        for (const step of order) one.run(step)
        if (one.missed) wrong.push(`${order.join(", ")}: ${one.missed}`)
      }
      expect(wrong.slice(0, 5)).toEqual([])
    })
})

test("tcsetattr repeats a writable slave edge even without input", () => {
  const tty = terminal(false)
  for (const request of [TtyIoctl.TCSETS, TtyIoctl.TCSETSW, TtyIoctl.TCSETSF]) {
    const before = tty.look()
    expect(before.writable).toBe(true)
    tty.set(RAW, request)
    expect(tty.notified).toBe(true)
    expect(tty.look().outSeq).toBe(before.outSeq + 1)
    expect(tty.look().seq).toBe(before.seq)
    expect(tty.edge()).toBe(false)
  }
})

test("tcsetattr repeats a slave input edge only while input is readable", () => {
  const tty = terminal(false)
  tty.set()
  expect(tty.edge()).toBe(false)
  tty.write(new Uint8Array(3))
  expect(tty.edge()).toBe(true)
  for (const settings of [RAW, CANON, RAW]) {
    tty.set(settings)
    expect(tty.edge()).toBe(true)
    expect(tty.edge()).toBe(false)
  }
  tty.set(rawTermios(4))
  expect(tty.look().readable).toBe(false)
  expect(tty.edge()).toBe(false)
  tty.set()
  expect(tty.edge()).toBe(true)
  tty.set(RAW, TtyIoctl.TCSETSW)
  expect(tty.edge()).toBe(true)
  tty.set(RAW, TtyIoctl.TCSETSF)
  expect(tty.look().waiting).toBe(0)
  expect(tty.edge()).toBe(false)
})

test("tcsetattr leaves unread master output alone", () => {
  const tty = terminal(true)
  tty.write(new Uint8Array(3))
  expect(tty.edge()).toBe(true)
  tty.set()
  expect(tty.edge()).toBe(false)
})

test("an end of file behind an unread line gives another edge without adding bytes", () => {
  const tty = terminal(false)
  tty.set(CANON)
  tty.write(new TextEncoder().encode("one\n"))
  expect(tty.edge()).toBe(true)
  tty.write(Uint8Array.of(createDefaultTermios().cc[TermiosCC.VEOF]!))
  expect(tty.edge()).toBe(true)
  expect(tty.look().waiting).toBe(4)
  expect(tty.read(MAX_READ)).toBe(4)
  expect(tty.read(MAX_READ)).toBe(0)
  expect(tty.look().readable).toBe(false)
})
