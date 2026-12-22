import type { TtyCaller } from "../../../proc/tty/caller.js"
import {
  TtyController,
  type TtyOpResult,
  type TtyParkContext,
} from "../../../proc/tty/controller.js"
import {
  allocateTtyTable,
  createDefaultTermios,
  encodeTermios,
  TERMIOS_BYTES,
  TermiosCC,
  TtyIoctl,
  TtyOpenFlag,
  TtyTableView,
} from "../../../proc/tty/table.js"
import {
  MASTERS,
  NewsKind,
  SLAVES,
  Withdrawal,
  type Mode,
  type News,
  type Turn,
  type Unread,
} from "./terminal-plan.js"

const NOTHING = new Uint8Array(0)
const NS_PER_MS = 1_000_000
/** The first of the processes. 0 is nobody. */
const FIRST_PID = 100

const LaneState = {
  CALLED: "called",
  PARKED: "parked",
  CLAIMED: "claimed",
  /** Answered, taken back, or gone with its process. */
  OVER: "over",
} as const
type LaneState = (typeof LaneState)[keyof typeof LaneState]

/** What happened, in order, since somebody last asked. */
let news: News[] = []

/** The words that a waiting process and the owner share: only one of them can end the wait. */
class Lane implements TtyParkContext {
  private state: LaneState = LaneState.CALLED
  private yieldsAtClaim = false

  constructor(
    private readonly who: number,
    private readonly call: number,
  ) {}

  onPark(): void {
    this.state = LaneState.PARKED
  }

  isCancelled(): boolean {
    return this.state !== LaneState.PARKED
  }

  tryClaim(): boolean {
    if (this.yieldsAtClaim) this.withdraw()
    if (this.state !== LaneState.PARKED) return false
    this.state = LaneState.CLAIMED
    return true
  }

  complete(result: number, bytes: Uint8Array = NOTHING): void {
    news.push(this.answer(result, bytes, this.state === LaneState.CLAIMED))
    this.state = LaneState.OVER
  }

  answer(result: number, bytes: Uint8Array, isDue: boolean): News {
    const { who, call } = this
    return { kind: NewsKind.ANSWER, who, call, at: performance.now(), isDue, result, bytes }
  }

  withdraw(): void {
    if (this.state !== LaneState.PARKED) return
    this.state = LaneState.OVER
    const { who, call } = this
    news.push({ kind: NewsKind.WITHDRAWN, who, call, at: performance.now() })
  }

  withdrawAtClaim(): void {
    this.yieldsAtClaim = true
  }

  /** Nobody is left who could hear an answer. */
  abandon(): void {
    this.state = LaneState.OVER
  }
}

interface Process {
  readonly caller: TtyCaller
  readonly endpoint: number
  lane?: Lane
}

const stopped = new Set<number>()
const processes = new Map<number, Process>()
let controller: TtyController
let table: TtyTableView
/** Where the table has the terminal. */
let slot: number

/** Each process has one image, a session of its own and no controlling terminal. */
function callerOf(who: number): TtyCaller {
  const pid = FIRST_PID + who
  const ids = { pid, logicalPid: pid, pgid: pid, sid: pid }
  return { imageKey: pid, holder: pid, ...ids, uid: 0, gid: 0 }
}

/** No byte means anything to a raw terminal. */
function rawTermios({ vmin, vtime }: Mode): Uint8Array {
  const termios = createDefaultTermios()
  Object.assign(termios, { iflag: 0, oflag: 0, lflag: 0 })
  termios.cc[TermiosCC.VMIN] = vmin
  termios.cc[TermiosCC.VTIME] = vtime
  const bytes = new Uint8Array(TERMIOS_BYTES)
  encodeTermios(termios, bytes)
  return bytes
}

/** One pseudo-terminal, both ends of which several processes hold. */
export function open(mode: Mode): void {
  const shared = allocateTtyTable()
  table = new TtyTableView(shared)
  controller = new TtyController(shared, {
    signalGroup() {},
    signalSessionLeader() {},
    hasLiveGroupInSession: () => true,
    isSigttouIgnoredOrBlocked: () => false,
    isCallerStopped: ({ logicalPid }) => stopped.has(logicalPid),
    resolveCaller: (imageKey) => processes.get(imageKey - FIRST_PID)?.caller,
    nowNs: () => BigInt(Math.round(performance.now() * NS_PER_MS)),
  })
  const first = callerOf(0)
  const master = controller.openPtmx(first, TtyOpenFlag.NOCTTY)
  slot = master.slot
  setUp(controller.ioctl(first, master.endpointId, TtyIoctl.TIOCSPTLCK, 0, NOTHING))
  processes.set(0, { caller: first, endpoint: master.endpointId })
  for (let who = 1; who < MASTERS; who++) {
    const caller = callerOf(who)
    const { transferId } = controller.retainTransfer(first.holder, master.endpointId)
    const { endpointId } = controller.adoptTransfer(caller.holder, transferId)
    processes.set(who, { caller, endpoint: endpointId })
  }
  for (let who = MASTERS; who < MASTERS + SLAVES; who++) {
    const caller = callerOf(who)
    const { generation } = master
    const slave = controller.openSlaveBySlot(caller, slot, generation, TtyOpenFlag.NOCTTY)
    processes.set(who, { caller, endpoint: slave.endpointId })
  }
  const { caller, endpoint } = processOf(MASTERS)
  setUp(controller.ioctl(caller, endpoint, TtyIoctl.TCSETS, 0, rawTermios(mode)))
}

function setUp(answer: TtyOpResult): void {
  if (answer.kind === "parked" || answer.result !== 0) throw new Error("The terminal is not set up")
}

function processOf(who: number): Process {
  const process = processes.get(who)
  if (!process) throw new Error(`Process ${who} has ended`)
  return process
}

function take(): readonly News[] {
  const taken = news
  news = []
  return taken
}

function turn(run: () => void): Turn {
  const before = take()
  run()
  return { before, after: take(), now: performance.now(), unread: unread() }
}

function unread(): Unread | undefined {
  const { live, master, slave } = table.readSlot(slot)
  return live ? { input: slave.nbytes ?? 0, output: master.nbytes ?? 0 } : undefined
}

function call(who: number, id: number, run: (process: Process, lane: Lane) => TtyOpResult): Turn {
  return turn(() => {
    const process = processOf(who)
    const lane = new Lane(who, id)
    process.lane = lane
    const answer = run(process, lane)
    if (answer.kind === "parked") return
    // Its own effect comes first, before what that did for the others.
    news.unshift(lane.answer(answer.result, answer.payload ?? NOTHING, true))
    lane.abandon()
  })
}

export function read(who: number, id: number, size: number): Turn {
  return call(who, id, ({ caller, endpoint }, lane) =>
    controller.read(caller, endpoint, size, false, lane),
  )
}

export function write(who: number, id: number, bytes: Uint8Array): Turn {
  return call(who, id, ({ caller, endpoint }, lane) =>
    controller.write(caller, endpoint, bytes, false, lane),
  )
}

export function withdraw(who: number, how: Withdrawal): Turn {
  return turn(() => {
    const { lane, caller } = processOf(who)
    if (how === Withdrawal.AT_CLAIM) return lane?.withdrawAtClaim()
    lane?.withdraw()
    if (how === Withdrawal.TOLD) controller.pruneCancelledWaiters(caller.imageKey)
  })
}

export function stop(who: number): Turn {
  return turn(() => {
    stopped.add(processOf(who).caller.logicalPid)
  })
}

export function resume(who: number, handled: boolean): Turn {
  return turn(() => {
    const { logicalPid, imageKey } = processOf(who).caller
    stopped.delete(logicalPid)
    controller.onProcessContinued(logicalPid, new Set(handled ? [imageKey] : []))
  })
}

/** The process ends, whatever it waits for. */
export function leave(who: number): Turn {
  return turn(() => {
    const { lane, caller } = processOf(who)
    lane?.abandon()
    processes.delete(who)
    controller.retireImage(caller.imageKey)
  })
}

export function listen(): Turn {
  return turn(() => {})
}

export function dispose(): Turn {
  return turn(() => controller.dispose())
}

/** What the owner still keeps. Its timers show in the world. */
export function kept(): Readonly<Record<string, number>> {
  const { parkedWaiterCount, activeTransferCount, liveCount } = controller
  return { waiters: parkedWaiterCount, transfers: activeTransferCount, terminals: liveCount }
}
