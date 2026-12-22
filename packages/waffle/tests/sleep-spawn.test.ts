import { afterEach, expect, test } from "bun:test"
import { RIGHT_FD_READ, RIGHT_FD_SEEK, RIGHT_FD_TELL } from "../core/rights.js"
import { SLEEP_YIELD_RC } from "../core/control/sleep.js"
import { EBADF } from "../core/control/errno.js"
import { FDFLAG_NONBLOCK } from "../core/fd-flags.js"
import { InterruptProfile } from "../core/interrupt-profile.js"
import { StageActionKind } from "../vfs/kernel/stage-action-kind.js"
import { ContinuationAbi as abi } from "../interrupt/continuation-abi.js"
import { loadWafflify } from "../interrupt/wafflify-prepare.js"
import { WasmSleepImport } from "../memory/wasm-format.js"
import { ProcessExitKind, WaitIdOptions, WaitIdType } from "../proc/types.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import { createRuntime } from "../runtime.js"
import { bounded } from "../testing/page-runner/driver.js"
import { withIsolatedLedger } from "./fixtures/fake-finalizer.js"
import { compileWat } from "./fixtures/preview1-runtime.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"
import { SleepObserver, sleepPlatform, SLEPT, WOKE } from "./sleep-observer.js"
import { SLEEP_ARENA } from "./sleep-worker-fixture.js"

useGlobalWorkerRestore(afterEach)

const CAP_MS = 90_000
const PARENT = "/bin/sleep-spawn"
const CHILD = "/bin/describe"
/** Preview 1 numbers the root preopen after stdio. */
const ROOT = 3

/** What the parent holds before it sleeps, besides the terminal at 0, 1 and 2. */
const Held = {
  /** Duplicates of standard input. The last two are marked close-on-exec and read-only. */
  DUP: 10,
  MARKED: 11,
  READ_ONLY: 12,
  FILE: 13,
  HOSTS: 14,
} as const

const FILE_TEXT = "0123456789"
const HOSTS_START = "127.0.0.1"
/** How far the parent reads into each file before it sleeps, and the child after it. */
const STEP = 2

const At = { READ: 256, IOV: 264, COUNT: 280, OPENED: 284, INFO: 320, FDSTAT: 384, PATH: 448 }
const LINE = 512
const REQUEST = 65_536
const SI_STATUS = 8
const FDSTAT_FLAGS = 2
/** A refused spawn exits with this plus its error number, so the failure names itself. */
const SPAWN_FAILED = 100

/** One descriptor as the child reports it: `fd_fdstat_get` twice, then what a read returned. */
const Record = { ERRNO: 0, STAT: 8, SHARED: 32, READ_ERRNO: 56, READ: 60, BYTES: 64 } as const
/** The child reports descriptors 0 up to this one. */
const REPORTED = 16
const REPORT = 4096

const DUP_EXACT = 2
const DUP_CLOEXEC = 1

const escaped = (text: string) =>
  Array.from(
    new TextEncoder().encode(text),
    (byte) => `\\${byte.toString(16).padStart(2, "0")}`,
  ).join("")
const word = (value: number) => {
  const bytes = new Uint8Array(4)
  new DataView(bytes.buffer).setUint32(0, value, true)
  return Array.from(bytes, (byte) => `\\${byte.toString(16).padStart(2, "0")}`).join("")
}
const check = (value: string, expected: number, code: number) =>
  `(if (i32.ne ${value} (i32.const ${expected})) (then (call $exit (i32.const ${code}))))`

const PATHS = `input${"etc/hosts"}report`
const PathAt = { FILE: At.PATH, HOSTS: At.PATH + 5, REPORT: At.PATH + 14 }
const FILE_RIGHTS = RIGHT_FD_READ | RIGHT_FD_SEEK | RIGHT_FD_TELL

/** Open a file, move it to `fd` and read its first bytes. */
const openAt = (path: number, length: number, fd: number, code: number) => `
  ${check(
    `(call $open (i32.const ${ROOT}) (i32.const 0) (i32.const ${path}) (i32.const ${length})
      (i32.const 0) (i64.const ${FILE_RIGHTS}) (i64.const 0) (i32.const 0) (i32.const ${At.OPENED}))`,
    0,
    code,
  )}
  ${check(`(call $fd_dup (i32.load (i32.const ${At.OPENED})) (i32.const ${fd}) (i32.const ${DUP_EXACT}))`, fd, code)}
  ${check(`(call $close (i32.load (i32.const ${At.OPENED})))`, 0, code)}
  ${check(`(call $fd_read (i32.const ${fd}) (i32.const ${At.IOV}) (i32.const 1) (i32.const ${At.COUNT}))`, 0, code)}`

/** How the parent starts the program that reports its descriptors. */
const Call = { SPAWN: "spawn", EXEC: "exec" } as const
type Call = (typeof Call)[keyof typeof Call]

/** Reaps the child whose pid is in `$rc`, then exits with the flags of its own standard input. */
const reap = `
  ${check(`(call $waitid (i32.const ${WaitIdType.P_PID}) (local.get $rc) (i32.const ${WaitIdOptions.WEXITED}) (i32.const ${At.INFO}))`, 0, 31)}
  ${check(`(i32.load (i32.const ${At.INFO + SI_STATUS}))`, 0, 32)}
  ;; The child changed a flag of the description it shares with this descriptor.
  ${check(`(call $fdstat (i32.const 0) (i32.const ${At.FDSTAT}))`, 0, 33)}
  (call $exit (i32.load16_u (i32.const ${At.FDSTAT + FDSTAT_FLAGS})))`

/** Holds several descriptors of its terminal, reads a line, then runs `request` by `call`. */
async function startingReader(call: Call, request: object) {
  const text = JSON.stringify(request)
  const arena = `(i32.const ${SLEEP_ARENA}) (i32.const ${abi.static_arena.bytes})`
  const bytes = await compileWat(
    "sleep-spawn.wat",
    `(module
      (import "wafflify" "suspend" (func $suspend (param i32 i32) (result i32)))
      (import "runtime_proc" "${WasmSleepImport.READ}" (func $read (param i32 i32 i32 i32) (result i32)))
      (import "runtime_proc" "${WasmSleepImport.RESERVE}" (func $sleep (param i32 i32) (result i32)))
      (import "runtime_proc" "${WasmSleepImport.RESUME}" (func $woke (result i32)))
      (import "runtime_proc" "${call}" (func $start (param i32 i32) (result i32)))
      (import "runtime_proc" "waitid" (func $waitid (param i32 i32 i32 i32) (result i32)))
      (import "runtime_proc" "fd_dup" (func $fd_dup (param i32 i32 i32) (result i32)))
      (import "runtime_proc" "fd_cloexec" (func $cloexec (param i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "path_open" (func $open (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "fd_read" (func $fd_read (param i32 i32 i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "fd_close" (func $close (param i32) (result i32)))
      (import "wasi_snapshot_preview1" "fd_fdstat_get" (func $fdstat (param i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "fd_fdstat_set_rights" (func $rights (param i32 i64 i64) (result i32)))
      (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
      (memory (export "memory") 2 4)
      (global $ref funcref (ref.null func))
      (data (i32.const ${At.READ}) "${word(LINE)}${word(7)}")
      (data (i32.const ${At.IOV}) "${word(LINE)}${word(STEP)}")
      (data (i32.const ${At.PATH}) "${PATHS}")
      (data (i32.const ${REQUEST}) "${escaped(text)}")
      (func $duplicate (param $fd i32)
        (if (i32.ne (call $fd_dup (i32.const 0) (local.get $fd) (i32.const ${DUP_EXACT})) (local.get $fd))
          (then (call $exit (i32.const 41)))))
      (func (export "_start") (local $rc i32)
        ;; An immutable reference global keeps the rewind copy in this module.
        (drop (global.get $ref))
        (call $duplicate (i32.const ${Held.DUP}))
        (call $duplicate (i32.const ${Held.MARKED}))
        (call $duplicate (i32.const ${Held.READ_ONLY}))
        ${check(`(call $cloexec (i32.const ${Held.MARKED}) (i32.const ${DUP_CLOEXEC}))`, 0, 42)}
        ${check(`(call $rights (i32.const ${Held.READ_ONLY}) (i64.const ${RIGHT_FD_READ}) (i64.const 0))`, 0, 43)}
        ${openAt(PathAt.FILE, 5, Held.FILE, 44)}
        ${openAt(PathAt.HOSTS, 9, Held.HOSTS, 45)}
        (block $line (loop $again
          (local.set $rc (call $read (i32.const 0) (i32.const ${At.READ}) (i32.const 1) (i32.const ${At.COUNT})))
          (br_if $line (i32.eqz (local.get $rc)))
          ${check("(local.get $rc)", SLEEP_YIELD_RC, 11)}
          ${check(`(call $sleep ${arena})`, 0, 12)}
          (drop (call $suspend ${arena}))
          ${check("(call $woke)", 0, 13)}
          (br $again)))
        (local.set $rc (call $start (i32.const ${REQUEST}) (i32.const ${text.length})))
        (if (i32.lt_s (local.get $rc) (i32.const 0))
          (then (call $exit (i32.sub (i32.const ${SPAWN_FAILED}) (local.get $rc)))))
        ${reap}))`,
  )
  const prepare = await loadWafflify()
  return prepare(bytes, InterruptProfile.Ordinary)
}

/** Writes a record of every descriptor it started with to `/report`, changing a flag of `shared`. */
function describer(shared: number) {
  const forEach = (body: string) => `
    (local.set $fd (i32.const 0))
    (loop $next
      (local.set $at (i32.add (i32.const ${REPORT}) (i32.mul (local.get $fd) (i32.const ${Record.BYTES}))))
      ${body}
      (local.set $fd (i32.add (local.get $fd) (i32.const 1)))
      (br_if $next (i32.lt_u (local.get $fd) (i32.const ${REPORTED}))))`
  return compileWat(
    "describe.wat",
    `(module
      (import "wasi_snapshot_preview1" "path_open" (func $open (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "fd_read" (func $read (param i32 i32 i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "fd_fdstat_get" (func $fdstat (param i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "fd_fdstat_set_flags" (func $set_flags (param i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
      (memory (export "memory") 1)
      (data (i32.const ${At.PATH}) "${PATHS}")
      (func (export "_start") (local $fd i32) (local $at i32)
        ${forEach(`
          (i32.store (local.get $at)
            (call $fdstat (local.get $fd) (i32.add (local.get $at) (i32.const ${Record.STAT}))))`)}
        ${check(`(call $set_flags (i32.const ${shared}) (i32.const ${FDFLAG_NONBLOCK}))`, 0, 51)}
        ${forEach(`
          (drop (call $fdstat (local.get $fd) (i32.add (local.get $at) (i32.const ${Record.SHARED}))))
          ;; Every shared terminal description is nonblocking now, and no input is left.
          (i32.store (i32.const ${At.IOV}) (i32.add (local.get $at) (i32.const ${Record.READ})))
          (i32.store (i32.const ${At.IOV + 4}) (i32.const ${STEP}))
          (i32.store (i32.add (local.get $at) (i32.const ${Record.READ_ERRNO}))
            (call $read (local.get $fd) (i32.const ${At.IOV}) (i32.const 1) (i32.const ${At.COUNT})))`)}
        ${check(
          `(call $open (i32.const ${ROOT}) (i32.const 0) (i32.const ${PathAt.REPORT}) (i32.const 6)
            (i32.const 9) (i64.const 64) (i64.const 0) (i32.const 0) (i32.const ${At.OPENED}))`,
          0,
          52,
        )}
        (i32.store (i32.const ${At.IOV}) (i32.const ${REPORT}))
        (i32.store (i32.const ${At.IOV + 4}) (i32.const ${REPORTED * Record.BYTES}))
        (call $exit (call $write (i32.load (i32.const ${At.OPENED})) (i32.const ${At.IOV}) (i32.const 1) (i32.const ${At.COUNT})))))`,
  )
}

interface Reported {
  readonly errno: number
  readonly filetype: number
  readonly rights: bigint
  /** The flags after the child set `O_NONBLOCK` on one descriptor. */
  readonly flags: number
  readonly read: string
}

function decodeReport(bytes: Uint8Array): Reported[] {
  expect(bytes.byteLength).toBe(REPORTED * Record.BYTES)
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  return Array.from({ length: REPORTED }, (_, fd) => {
    const at = fd * Record.BYTES
    return {
      errno: view.getUint32(at + Record.ERRNO, true),
      filetype: view.getUint8(at + Record.STAT),
      rights: view.getBigUint64(at + Record.STAT + 8, true),
      flags: view.getUint16(at + Record.SHARED + FDSTAT_FLAGS, true),
      read: new TextDecoder().decode(bytes.subarray(at + Record.READ, at + Record.READ + STEP)),
    }
  })
}

interface Outcome {
  readonly raw: Uint8Array
  readonly report: Reported[]
}

/** Run the parent, asleep before its line or not, and return what its child was given. */
async function startAfterRead({ call, request, shared }: Case, sleeps: boolean): Promise<Outcome> {
  const [prepared, child] = await Promise.all([startingReader(call, request), describer(shared)])
  return withIsolatedLedger(sleepPlatform, async () => {
    const probe = new SleepObserver()
    const runtime = createRuntime({
      sharedMemory: sleepPlatform,
      filesystem: { storage: "memory" },
    })
    try {
      await installPrograms(runtime, [
        defineProgramPackage({
          name: "sleep-spawn",
          programs: [
            { path: PARENT, source: async () => prepared.bytes, prepared: prepared.receipt },
            { path: CHILD, source: async () => child },
          ],
        }),
      ])
      await runtime.filesystem.writeFile("/input", FILE_TEXT)
      const terminal = runtime.openTerminal()
      const input = new TextEncoder().encode("K\n")
      if (!sleeps) expect(terminal.write(input)).toBe(input.length)
      const command = runtime.spawn(PARENT, [], { terminal })
      if (sleeps) {
        await probe.settled(1, command.result)
        expect(terminal.write(input)).toBe(input.length)
      }
      const { exit } = await bounded(command.result, 30_000, "spawn")
      // A parent exits with the flags of its own standard input, and the program itself with 0.
      const code = call === Call.SPAWN ? FDFLAG_NONBLOCK : 0
      expect(exit).toMatchObject({ kind: ProcessExitKind.EXITED, code })
      expect(probe.trace).toEqual(sleeps ? SLEPT.concat(WOKE) : [])
      const raw = await runtime.filesystem.readFile("/report")
      if (!raw) throw new Error("the program wrote no report")
      return { raw, report: decodeReport(raw) }
    } finally {
      probe.restore()
      await runtime.dispose()
    }
  })
}

const image = { executable: CHILD, argv: [CHILD], env: {}, cwd: "/" }
const request = { ...image, job: -1 }
const exact = (fileActions?: object[]) => ({
  ...request,
  exactDescriptors: true,
  ...(fileActions ? { fileActions } : {}),
})
const O_RDONLY = 0x04000000

/** What each descriptor of the child, or of the program the process became, must be. Any number left out must be closed. */
const Expect = {
  TERMINAL: "terminal",
  READ_ONLY: "read-only",
  FILE: "file",
  HOSTS: "hosts",
} as const
type Expect = (typeof Expect)[keyof typeof Expect]

interface Case {
  readonly call: Call
  readonly request: object
  /** A descriptor of the terminal, whose flags the child changes. */
  readonly shared: number
  readonly child: Readonly<Record<number, Expect>>
}

const inherited = {
  [Held.DUP]: Expect.TERMINAL,
  [Held.READ_ONLY]: Expect.READ_ONLY,
  [Held.FILE]: Expect.FILE,
  [Held.HOSTS]: Expect.HOSTS,
}
const stdio = { 0: Expect.TERMINAL, 1: Expect.TERMINAL, 2: Expect.TERMINAL }

const cases: Record<string, Case> = {
  "a list of terminals": {
    call: Call.SPAWN,
    request: {
      ...request,
      fds: [
        { child: 0, parent: 0 },
        { child: 1, parent: Held.DUP },
        { child: 6, parent: Held.READ_ONLY },
        { child: 7, parent: Held.MARKED },
      ],
    },
    shared: 1,
    child: { 0: Expect.TERMINAL, 1: Expect.TERMINAL, 6: Expect.READ_ONLY },
  },
  "a list of terminals and files": {
    call: Call.SPAWN,
    request: {
      ...request,
      fds: [
        { child: 7, parent: Held.FILE },
        { child: 5, parent: Held.DUP },
        { child: 8, parent: Held.HOSTS },
        { child: 0, parent: 1 },
      ],
    },
    shared: 5,
    child: { 0: Expect.TERMINAL, 5: Expect.TERMINAL, 7: Expect.FILE, 8: Expect.HOSTS },
  },
  "its exact table": {
    call: Call.SPAWN,
    request: exact(),
    shared: 0,
    child: { ...stdio, ...inherited },
  },
  "its table after ordered file actions": {
    call: Call.SPAWN,
    request: exact([
      { kind: StageActionKind.DUP2, oldFd: Held.READ_ONLY, newFd: 5 },
      // A marked descriptor reaches the child through a duplicate.
      { kind: StageActionKind.DUP2, oldFd: Held.MARKED, newFd: 6 },
      { kind: StageActionKind.OPEN, fd: 1, path: "/input", oflags: O_RDONLY },
      { kind: StageActionKind.OPEN, fd: 7, path: `/dev/fd/${Held.DUP}`, oflags: O_RDONLY },
      { kind: StageActionKind.CLOSE, fd: 2 },
      { kind: StageActionKind.DUP2, oldFd: Held.FILE, newFd: 8 },
      { kind: StageActionKind.CLOSEFROM, lowFd: Held.DUP },
    ]),
    shared: 0,
    child: {
      0: Expect.TERMINAL,
      1: Expect.FILE,
      5: Expect.READ_ONLY,
      6: Expect.TERMINAL,
      7: Expect.READ_ONLY,
      8: Expect.FILE,
    },
  },
}

const execs: Record<string, Case> = {
  "a list": {
    call: Call.EXEC,
    request: {
      ...image,
      fds: [
        { child: ROOT, parent: ROOT },
        { child: 0, parent: 0 },
        { child: 1, parent: Held.DUP },
        { child: 7, parent: Held.FILE },
        { child: 8, parent: Held.HOSTS },
      ],
    },
    shared: 1,
    child: { 0: Expect.TERMINAL, 1: Expect.TERMINAL, 7: Expect.FILE, 8: Expect.HOSTS },
  },
  "its exact table": {
    call: Call.EXEC,
    request: { ...image, fds: [], exactDescriptors: true },
    shared: 0,
    child: { ...stdio, ...inherited },
  },
}

const CHARACTER_DEVICE = 2
const RIGHT_WRITE = 64n
const isTerminal = (kind: Expect) => kind === Expect.TERMINAL || kind === Expect.READ_ONLY

function expectChild(report: readonly Reported[], { child }: Case): void {
  for (let fd = 0; fd < REPORTED; fd++) {
    if (fd === ROOT) continue
    const kind = child[fd]
    const got = report[fd]!
    if (kind === undefined) {
      expect({ fd, errno: got.errno }).toEqual({ fd, errno: EBADF })
      continue
    }
    expect({ fd, errno: got.errno }).toEqual({ fd, errno: 0 })
    if (!isTerminal(kind)) continue
    expect({ fd, filetype: got.filetype }).toEqual({ fd, filetype: CHARACTER_DEVICE })
    expect({ fd, flags: got.flags }).toEqual({ fd, flags: FDFLAG_NONBLOCK })
    expect((got.rights & RIGHT_WRITE) !== 0n).toBe(kind === Expect.TERMINAL)
  }
}

const titled = (given: Record<string, Case>, title: (name: string) => string) =>
  Object.entries(given).map(([name, one]) => [title(name), one] as const)

for (const [title, given] of titled(cases, (name) => `gives a child ${name}`).concat(
  titled(execs, (name) => `runs another program with ${name}`),
)) {
  test(
    `a process woken by input ${title} as one that never slept does`,
    async () => {
      const awake = await startAfterRead(given, false)
      expectChild(awake.report, given)
      const woken = await startAfterRead(given, true)
      expect(woken.report).toEqual(awake.report)
      expect(woken.raw).toEqual(awake.raw)
      for (const [fd, kind] of Object.entries(given.child)) {
        const { read } = woken.report[Number(fd)]!
        // The child reads on from where its parent stopped.
        if (kind === Expect.HOSTS) expect(read).toBe(HOSTS_START.slice(STEP, 2 * STEP))
        if (kind === Expect.FILE && fd !== "1") expect(read).toBe(FILE_TEXT.slice(STEP, 2 * STEP))
      }
    },
    CAP_MS,
  )
}
