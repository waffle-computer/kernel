import {
  atomicLoad,
  call,
  guestModule,
  i32,
  i64,
  notify,
  store,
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

export function threadExec(secondary: boolean) {
  const { write, invoke } = replacement()
  const replace = write.concat(invoke)
  const spawn = i32(0).concat(call(SPAWN), [DROP])
  const ready = store(READY, i32(1)).concat(notify(READY))
  return guestModule({
    imports,
    initial: spawn.concat(secondary ? ready.concat(wait64(PARKED)) : wait32(READY).concat(replace)),
    secondary: secondary ? wait32(READY).concat(replace) : ready.concat(wait32(PARKED)),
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
/** The old image stores 1 here when it runs on after the owner refused its request. */
export const ranOn = 124
/** What a thread of the old image asks the process to end with. The exec must win over it. */
export const overtakenCode = 99
const THREAD_ID_OF = 3
const I32_LT_S = 0x48
const I32_GT_S = 0x4a
const threadIdOf = (tid: number) => i32(tid).concat(call(THREAD_ID_OF))
const threadIdImport = { module: "runtime_proc", name: "thread_id_of", params: [0x7f] }
const untilSealed = whileTrue(atomicLoad(sealedGate).concat(I32_EQZ), [])
const endProcess = i32(overtakenCode).concat(call(EXIT))

/** How a thread that runs guest code through the seal ends afterwards. */
export const overtakenEnds = {
  "calls proc_exit": untilSealed.concat(endProcess),
  traps: untilSealed.concat(UNREACHABLE),
  "is refused an owner request": untilSealed.concat(
    when(threadIdOf(1).concat(i32(0), I32_LT_S), store(ranOn, i32(1))),
    endProcess,
  ),
} as const
/** Asks the owner over and over, so the seal lands at any point of a request. */
export const askingEnd = whileTrue(threadIdOf(1).concat(i32(0), I32_GT_S), []).concat(endProcess)

/** One thread execs while the other runs `end`. */
export function runningSiblingExec(end: number[], secondary = false) {
  const { write, invoke } = replacement()
  const replace = write.concat(invoke)
  const spawn = i32(0).concat(call(SPAWN), [DROP])
  const ready = store(READY, i32(1)).concat(notify(READY))
  const main = secondary ? ready.concat(end) : wait32(READY).concat(replace)
  return guestModule({
    imports: imports.concat(threadIdImport),
    initial: spawn.concat(main),
    secondary: secondary ? wait32(READY).concat(replace) : ready.concat(end),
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
const TERMINAL_PATH = 1024
const OPENED_FD = 256
const OPEN_ERRNO = 260
const FDSTAT_AT = 2048
const FDSTAT_ERRNO = 2100
/** The root preopen, where the main opens `/dev/ptmx`. */
const ROOT_PREOPEN = 3
/** The lowest free descriptor after the root preopen, which the opened master takes. */
const terminalFd = 4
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
const I32_STORE = [0x36, 2, 0]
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
  const path = new TextEncoder().encode("dev/ptmx")
  const view = new DataView(path.buffer)
  const writePath = [0, 4].flatMap((offset) =>
    store(TERMINAL_PATH + offset, i32(view.getInt32(offset, true))),
  )
  const open = i32(OPEN_ERRNO).concat(
    i32(ROOT_PREOPEN),
    i32(0),
    i32(TERMINAL_PATH),
    i32(path.length),
    i32(0),
    i64(rightsBase),
    i64(0n),
    i32(0),
    i32(OPENED_FD),
    call(PATH_OPEN),
    I32_STORE,
  )
  const spawn = i32(0).concat(call(SPAWN), [DROP])
  const ready = store(READY, i32(1)).concat(notify(READY))
  return guestModule({
    imports: terminalImports,
    initial: spawn.concat(writePath, open, ready, wait64(PARKED)),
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
