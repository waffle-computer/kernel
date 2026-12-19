import { RuntimeSignalMode } from "../../core/control/signal-restart.js"
import { RIGHT_FD_READ, RIGHT_FD_WRITE } from "../../core/rights.js"
import { Signal } from "../../proc/types.js"
import {
  atomicLoad,
  call,
  guestModule,
  i32,
  i64,
  notify,
  role,
  signal,
  spawn,
  store,
  swallow,
  wait32,
  wait32Result,
  UNREACHABLE,
  wait64,
  when,
  whileTrue,
  type GuestFunctionImport,
} from "../threads-guest-module.js"

const SPAWN = 0
const EXIT = 1
const EXEC = 2
const DROP = 0x1a
const REQUEST = 512
const READY = 32
const PARKED = 64
const NAP_NS = 1_000_000n
const I32_EQZ = 0x45
const I32_SUB = 0x6b
const imports: GuestFunctionImport[] = [
  { module: "wasi", name: "thread-spawn", params: [0x7f] },
  { name: "proc_exit", params: [0x7f], result: false },
  { module: "runtime_proc", name: "exec", params: [0x7f, 0x7f] },
]
export const successorCode = 47
export const successorPath = "/bin/after"

export const execGate = 112
export const successorEntered = 116

export function execSuccessor() {
  const entered = store(successorEntered, i32(1)).concat(notify(successorEntered))
  return guestModule({ imports, initial: entered.concat(i32(successorCode), call(EXIT)) })
}

/** A returned exec always exits with its errno. Only the new image can report success. */
function replacement() {
  const request = new TextEncoder().encode(
    JSON.stringify({
      executable: successorPath,
      argv: [successorPath],
      env: {},
      cwd: "/",
      exactDescriptors: true,
    }),
  )
  const bytes = new Uint8Array(request.length + 3)
  bytes.set(request)
  const view = new DataView(bytes.buffer)
  const write: number[] = []
  for (let offset = 0; offset < request.length; offset += 4)
    write.push(...store(REQUEST + offset, i32(view.getInt32(offset, true))))
  return { write, invoke: i32(REQUEST).concat(i32(request.length), call(EXEC), call(EXIT)) }
}

export const execProgress = {
  mainEntered: 72,
  spawnResult: 76,
  siblingEntered: 80,
  requesting: 84,
} as const

export function threadExec(secondary: boolean) {
  const { write, invoke } = replacement()
  const p = execProgress
  const replace = wait32(READY).concat(write, store(p.requesting, i32(1)), invoke)
  const answer = atomicLoad(p.spawnResult)
  const start = store(p.mainEntered, i32(1)).concat(
    store(p.spawnResult, spawn(0)),
    when(answer.concat(i32(0), I32_LT_S), i32(0).concat(answer, I32_SUB, call(EXIT))),
  )
  const ready = store(READY, i32(1)).concat(notify(READY))
  return guestModule({
    imports,
    initial: start.concat(secondary ? ready.concat(wait64(PARKED)) : replace),
    secondary: store(p.siblingEntered, i32(1)).concat(
      secondary ? replace : ready.concat(wait32(PARKED)),
    ),
  })
}

/** Main execs while its sibling wakes about every millisecond, at any point of the exec. */
export function wakingSiblingExec() {
  const { write, invoke } = replacement()
  const spawn = i32(0).concat(call(SPAWN), [DROP])
  const nap = wait32Result(PARKED, NAP_NS).concat([DROP])
  return guestModule({
    imports,
    initial: spawn.concat(wait32(READY), write, invoke),
    secondary: store(READY, i32(1)).concat(notify(READY), whileTrue(i32(1), nap)),
  })
}

/** The test stores 1 here once the exec is sealed, while the old image still runs. */
export const sealedGate = 120
/** The old image stores 1 here when it runs on after its request was refused. */
export const ranOn = 124
/** The old image stores 1 here right before what it does to end. */
export const attempted = 128
/** What a thread of the old image asks the process to end with. The exec must win over it. */
const overtakenCode = 99
const THREAD_ID_OF = 3
const I32_LT_S = 0x48
const I32_GT_S = 0x4a
const threadIdOf = (tid: number) => i32(tid).concat(call(THREAD_ID_OF))
const threadIdImport = { module: "runtime_proc", name: "thread_id_of", params: [0x7f] }
const untilSealed = whileTrue(atomicLoad(sealedGate).concat(I32_EQZ), []).concat(signal(attempted))
const endProcess = i32(overtakenCode).concat(call(EXIT))
const runOn = store(ranOn, i32(1)).concat(endProcess)

const SIGNAL = 4
const TERMINAL_OPEN = 5
const TERMINAL_WRITE = 6
const siblingImports = imports.concat(
  threadIdImport,
  { module: "runtime_proc", name: "signal", params: [0x7f, 0x7f] },
  { name: "path_open", params: [0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 0x7e, 0x7e, 0x7f, 0x7f] },
  { name: "fd_write", params: [0x7f, 0x7f, 0x7f, 0x7f] },
)
const raise = (signum: number) =>
  i32(signum).concat(i32(RuntimeSignalMode.RAISE), call(SIGNAL), [DROP])

const TERMINAL_PATH = 1024
const OPENED_FD = 256
const OPEN_ERRNO = 260
/** The root preopen, where the main opens `/dev/ptmx`. */
const ROOT_PREOPEN = 3
/** The lowest free descriptor after the root preopen, which the opened master takes. */
const terminalFd = 4
const I32_STORE = [0x36, 2, 0]

/** Open `/dev/ptmx` as `terminalFd` with import `pathOpen`. */
function openTerminal(pathOpen: number, rightsBase = RIGHT_FD_READ | RIGHT_FD_WRITE) {
  const path = new TextEncoder().encode("dev/ptmx")
  const view = new DataView(path.buffer)
  const writePath = [0, 4].flatMap((offset) =>
    store(TERMINAL_PATH + offset, i32(view.getInt32(offset, true))),
  )
  return writePath.concat(
    i32(OPEN_ERRNO),
    i32(ROOT_PREOPEN),
    i32(0),
    i32(TERMINAL_PATH),
    i32(path.length),
    i32(0),
    i64(rightsBase),
    i64(0n),
    i32(0),
    i32(OPENED_FD),
    call(pathOpen),
    I32_STORE,
  )
}

/** What one thread does while the other calls exec. */
export interface SiblingEnd {
  /** Runs before the exec starts. */
  readonly prepare?: number[]
  readonly body: number[]
}

/** How a thread that runs guest code through the seal ends by itself. */
export const overtakenEnds: Readonly<Record<string, SiblingEnd>> = {
  "calls proc_exit": { body: untilSealed.concat(endProcess) },
  traps: { body: untilSealed.concat(UNREACHABLE) },
}
/** Requests that fail only because of the exec. Any thread can make them. */
export const refusedEnds: Readonly<Record<string, SiblingEnd>> = {
  "is refused an owner request": {
    body: untilSealed.concat(
      when(threadIdOf(1).concat(i32(0), I32_LT_S), store(ranOn, i32(1))),
      endProcess,
    ),
  },
  "catches everything its refused request throws": {
    body: untilSealed.concat(swallow(threadIdOf(1).concat([DROP])), runOn),
  },
  "is refused a job-control signal": {
    body: untilSealed.concat(raise(Signal.SIGTSTP), runOn),
  },
}

const WRITE_VECTOR = 1200
/** Only main makes these. They fail before they wait, so no wait's own check can end the thread. */
export const mainRefusedEnds: Readonly<Record<string, SiblingEnd>> = {
  "is refused a signal to itself": { body: untilSealed.concat(raise(Signal.SIGUSR1), runOn) },
  "is refused a terminal write": {
    prepare: openTerminal(TERMINAL_OPEN).concat(
      store(WRITE_VECTOR, i32(TERMINAL_PATH)),
      store(WRITE_VECTOR + 4, i32(1)),
    ),
    body: untilSealed.concat(
      i32(terminalFd),
      i32(WRITE_VECTOR),
      i32(1),
      i32(WRITE_VECTOR + 8),
      call(TERMINAL_WRITE),
      [DROP],
      runOn,
    ),
  },
}
/** Runs guest code until the exec stops it. */
export const spinningEnd: SiblingEnd = { body: whileTrue(i32(1), []) }
/** Asks the owner over and over, so the seal lands at any point of a request. */
export const askingEnd: SiblingEnd = {
  body: whileTrue(threadIdOf(1).concat(i32(0), I32_GT_S), []).concat(endProcess),
}

/** One thread execs while the other runs `end`. */
export function runningSiblingExec({ prepare = [], body }: SiblingEnd, secondary = false) {
  const { write, invoke } = replacement()
  const replace = write.concat(invoke)
  const spawn = i32(0).concat(call(SPAWN), [DROP])
  const end = prepare.concat(store(READY, i32(1)), notify(READY), body)
  const exec = wait32(READY).concat(replace)
  return guestModule({
    imports: siblingImports,
    initial: spawn.concat(secondary ? end : exec),
    secondary: secondary ? exec : end,
  })
}

/** The test stores 1 here once the late thread's attachment will be held. */
export const lateGate = 132
/**
 * One secondary execs at `execGate` while main starts a second one, which must never run. Main
 * waits for `lateGate` before it starts that one.
 */
export function execDuringThreadStart() {
  const { write, invoke } = replacement()
  const exec = write.concat(wait32(execGate), invoke)
  return guestModule({
    imports,
    initial: i32(0).concat(call(SPAWN), [DROP], wait32(lateGate), i32(1), call(SPAWN), [DROP]),
    secondary: role(0, exec).concat(endProcess),
  })
}

/** Ends with the negated answer for a thread that does not exist. */
export function missingThread() {
  return guestModule({
    imports: imports.concat(threadIdImport),
    initial: i32(0).concat(threadIdOf(THREAD_ID_OF), I32_SUB, call(EXIT)),
  })
}

/** The same module for every sibling count. The page supplies the count before entry. */
export const siblingCount = 108
export function parkedExecSource() {
  const { write, invoke } = replacement()
  const loadCount = i32(siblingCount).concat([0x28, 2, 0])
  const spawn = (index: number) =>
    loadCount.concat(i32(index), [0x4b, 0x04, 0x40], i32(index), call(SPAWN), [DROP, 0x0b])
  return guestModule({
    imports,
    initial: spawn(0).concat(spawn(1), spawn(2), write, wait32(execGate), invoke),
    secondary: wait64(PARKED),
  })
}

const PATH_OPEN = 3
const FDSTAT = 4
const FDSTAT_AT = 2048
const FDSTAT_ERRNO = 2100
const CHARACTER_DEVICE = 2
/** The successor's exit when the descriptor is not a terminal, or its fdstat errno past this. */
const notTerminalCode = 90
const fdstatFailedBase = 100
const terminalImports = imports.concat(
  {
    name: "path_open",
    params: [0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 0x7e, 0x7e, 0x7f, 0x7f],
  },
  { name: "fd_fdstat_get", params: [0x7f, 0x7f] },
)
const I32_LOAD = [0x28, 2, 0]
const I32_LOAD8_U = [0x2d, 0, 0]
const I32_EQ = 0x46
const I32_ADD = 0x6a
const IF = [0x04, 0x40]
const END = 0x0b

/**
 * The main opens a terminal its secondary never touches, then parks while the secondary replaces
 * the process with an exact exec. Stopping the siblings retires the main's image before the
 * snapshot; the successor checks it still has the terminal.
 */
export function threadExecWithTerminal(rightsBase: bigint) {
  const { write, invoke } = replacement()
  const spawn = i32(0).concat(call(SPAWN), [DROP])
  const ready = store(READY, i32(1)).concat(notify(READY))
  return guestModule({
    imports: terminalImports,
    initial: spawn.concat(openTerminal(PATH_OPEN, rightsBase), ready, wait64(PARKED)),
    secondary: wait32(READY).concat(write, invoke),
  })
}

/** Exits `successorCode` when `terminalFd` is a character device, as an inherited terminal is. */
export function terminalSuccessor() {
  const fdstat = i32(FDSTAT_ERRNO).concat(i32(terminalFd), i32(FDSTAT_AT), call(FDSTAT), I32_STORE)
  const isTerminal = i32(FDSTAT_AT).concat(I32_LOAD8_U, i32(CHARACTER_DEVICE), [I32_EQ], IF)
  const ok = isTerminal.concat(
    i32(successorCode),
    call(EXIT),
    [END],
    i32(notTerminalCode),
    call(EXIT),
  )
  const succeeded = i32(FDSTAT_ERRNO).concat(I32_LOAD, [I32_EQZ], IF, ok, [END])
  const failed = i32(fdstatFailedBase).concat(i32(FDSTAT_ERRNO), I32_LOAD, [I32_ADD], call(EXIT))
  return guestModule({ imports: terminalImports, initial: fdstat.concat(succeeded, failed) })
}
