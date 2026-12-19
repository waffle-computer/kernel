import { describe, expect, test } from "bun:test"
import { EAGAIN } from "../core/control/errno.js"
import type { TtyCaller } from "../proc/tty/caller.js"
import { TtyController, type TtyParkContext } from "../proc/tty/controller.js"
import {
  allocateTtyTable,
  createDefaultTermios,
  encodeTermios,
  TERMIOS_BYTES,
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

function rawTermios(): Uint8Array {
  const termios = createDefaultTermios()
  termios.lflag &= ~(TermiosLFlag.ICANON | TermiosLFlag.ECHO)
  termios.oflag &= ~TermiosOFlag.OPOST
  const payload = new Uint8Array(TERMIOS_BYTES)
  encodeTermios(termios, payload)
  return payload
}
const RAW = rawTermios()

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
  }
  const write = (bytes: Uint8Array) =>
    void controller.write(CALLER, writer.endpointId, bytes, false, park(false))

  let last = look()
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
    run: (step: Step) => steps[step](),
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

describe("an edge-triggered watch gets an event for every arrival and for nothing else", () => {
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
