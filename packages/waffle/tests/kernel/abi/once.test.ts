/** Every call reads a program's memory once: another thread may change it between two reads, see `Guest`. */
import "../../../kernel/core-install.ts"
import { afterAll, expect, test } from "bun:test"
import { BLOCK, FileActionKind } from "../../../kernel/abi/calls.ts"
import { wrapped } from "../../../kernel/abi/gate.ts"
import { ENDLESS, type Placement } from "../../../kernel/abi/placement.ts"
import { readAnyExec, readAnySpawn } from "../../../kernel/abi/today/exec-json.ts"
import { Access, EFAULT, PATH_MAX, writeByteString } from "../../../kernel/abi/wire.ts"
import { makeGuestImports } from "../../../kernel/calls/imports.ts"
import { MORE } from "../../../kernel/calls/more-imports.ts"
import { type Kind, type Shape, SHAPES } from "../../../kernel/lane/shapes.ts"
import { brokenRules } from "../audit/rules.ts"
import { LockTaken } from "../../../kernel/tables/lock.ts"
import { OpenFlag, ROOT_INO } from "../../../kernel/tables/files.ts"
import { PAGE } from "../../../kernel/tables/store.ts"
import type { Task } from "../../../kernel/worker/task/task.ts"
import { makeWorld, newWorker, OTHER, type World } from "../world.ts"
import { ChangingGuest } from "./changing.ts"
import { Core } from "../core/builds.ts"
import { chooseForFile } from "../scene.ts"

// This tries objects and calls that only the core in TypeScript has. The file goes with that one.
await chooseForFile(afterAll, Core.TYPESCRIPT)

const PAGES = 2
const WASI = "wasi_snapshot_preview1"
const FS = "runtime_fs"
const PROC = "runtime_proc"
const NET = "runtime_net"
const PIPE_BYTES = 4096
const CWD = -2
const WRITES = 2
/** Of the first pipe, since a program starts here without open files. */
const [READ_END, WRITE_END] = [0, 1]
/** Where the results of a call go. */
const OUT = 0x18000

type Call = (...args: (number | bigint)[]) => number
/** Without the Wasm functions that wait. A call that waits answers `BLOCK`. */
const direct: Placement<Task> = {
  plain: ({ broken }, call, signature) => wrapped(signature, call, broken),
  blocking: ({ broken }, { call, arity, signature = "i".repeat(arity) }) =>
    wrapped(signature, call as unknown as WebAssembly.ImportValue, broken),
  charge() {},
  renew: () => 0,
  budget: new WebAssembly.Global({ value: "i32", mutable: true }, ENDLESS),
  pause: () => 0 as never,
}
/** Calls that the shapes of the lane do not have. */
const OTHERS = [
  ...["random_get", "args_sizes_get", "environ_sizes_get", "clock_time_get"].map(
    (name) => `${WASI}.${name}`,
  ),
  `${FS}.path_mkfifo`,
  `${FS}.inotify_init1`,
  `${FS}.inotify_add_watch`,
  `${FS}.fd_flock`,
  `${FS}.fd_lock`,
  ...[
    "ppoll",
    "sigtimedwait",
    "eventfd",
    "timerfd_create",
    "timerfd_settime",
    "timerfd_gettime",
    "signalfd",
    "pidfd_open",
    "epoll_create1",
    "epoll_ctl",
    "epoll_pwait",
    "tty_openpt",
  ].map((name) => `${PROC}.${name}`),
  ...[
    "socket",
    "socketpair",
    "bind",
    "listen",
    "connect",
    "accept4",
    "getsockname",
    "getpeername",
    "getsockopt",
    "setsockopt",
    "send",
    "recv",
    "sendto",
    "recvfrom",
    "sendmsg",
    "recvmsg",
    "shutdown",
  ].map((name) => `${NET}.${name}`),
]
const NAMES = Array.from(new Set(Array.from(SHAPES.keys()).concat(Array.from(MORE), OTHERS)))

class Scene {
  readonly world: World = makeWorld()
  readonly guest = new ChangingGuest()
  private readonly imports: WebAssembly.Imports
  private top = 64
  constructor() {
    const { seat, calls, tasks, files } = this.world
    seat.proc = tasks[0]!
    seat.proc.isWatched = true
    this.guest.bind(new WebAssembly.Memory({ initial: PAGES, maximum: PAGES, shared: true }))
    files.actFor(0, 0)
    const wanted = NAMES.map((name) => ({ module: name.split(".")[0]!, name: name.split(".")[1]! }))
    this.imports = makeGuestImports(wanted, seat, this.guest, calls, direct)
  }
  bytes(bytes: Uint8Array): number {
    const at = this.top
    this.guest.own.set(bytes, at)
    this.top += (bytes.length + 15) & ~7
    return at
  }
  text(text: string): number {
    const bytes = new Uint8Array(text.length + 1)
    writeByteString(text, bytes, 0)
    return this.bytes(bytes)
  }
  words(...values: readonly number[]): number {
    return this.bytes(new Uint8Array(Uint32Array.from(values).buffer))
  }
  longs(...values: readonly bigint[]): number {
    return this.bytes(new Uint8Array(BigInt64Array.from(values).buffer))
  }
  make(name: string, ...args: (number | bigint)[]): number {
    const [module, field] = name.split(".") as [string, string]
    // As an i32, which has no -0.
    return (this.imports[module]![field] as unknown as Call)(...args) | 0
  }
  /** Each byte of the memory may be read once by this call. */
  call(name: string, ...args: (number | bigint)[]): number {
    this.guest.begin()
    const result = this.make(name, ...args)
    expect([name, Array.from(this.guest.twice).slice(0, 8)]).toEqual([name, []])
    return result
  }
  pipe(): void {
    expect(this.call(`${PROC}.pipe2`, OUT, 0)).toBe(0)
    expect(Array.from(new Int32Array(this.guest.memory.buffer, OUT, 2))).toEqual([
      READ_END,
      WRITE_END,
    ])
  }
  /** What came through the pipe. */
  drain(): Uint8Array {
    const { calls, seat } = this.world
    const into = new Uint8Array(PIPE_BYTES * 20)
    return into.subarray(0, Math.max(0, calls.read(seat.proc, READ_END, into)))
  }
  out(word = 0): number {
    return new Int32Array(this.guest.memory.buffer, OUT)[word]!
  }
  open(path: string, access: Access = Access.READ, flags = 0): number {
    const { calls, seat } = this.world
    return calls.open(seat.proc, CWD, path, true, flags, access, 0, 0o666)
  }
  names(dir: string): string[] {
    const { calls, seat } = this.world
    const names: string[] = []
    const fd = this.open(dir)
    calls.list(seat.proc, fd, 0, (name) => names.push(name) > 0)
    calls.close(seat.proc, fd)
    return names.filter((name) => name !== "." && name !== "..").toSorted()
  }
  /** Without those about kinds of files that the modules add, which these rules do not know. */
  faults(): string[] {
    return brokenRules(this.world.kernel, this.world.files, this.world.coreName).filter(
      (fault) => !/is of (kind|type)/.test(fault),
    )
  }
}

test("a write in pieces is one write of exactly these bytes, whatever happens to its list", () => {
  const scene = new Scene()
  scene.pipe()
  const pieces = ["one ", "", "two ", "three"].flatMap((text) => [scene.text(text), text.length])
  expect(
    scene.call(`${WASI}.fd_write`, WRITE_END, scene.words(...pieces), pieces.length / 2, OUT),
  ).toBe(0)
  expect(scene.out()).toBe(13)
  expect(new TextDecoder().decode(scene.drain())).toBe("one two three")
})

/** Changes the list when it has been read as far as its last word. */
function changedList(change: (list: Int32Array) => void): Uint8Array {
  const scene = new Scene()
  scene.pipe()
  const secret = scene.words(
    scene.bytes(new Uint8Array(2000).fill(0x5e)),
    2000,
    scene.bytes(new Uint8Array(2000).fill(0x5e)),
    2000,
  )
  scene.guest.change = undefined
  // Another program in this Worker writes first.
  expect(scene.call(`${WASI}.fd_write`, WRITE_END, secret, 2, OUT)).toBe(0)
  expect(scene.drain().length).toBe(4000)
  const mine = scene.words(
    scene.bytes(new Uint8Array(1000)),
    1000,
    scene.bytes(new Uint8Array(1000)),
    1000,
  )
  const list = new Int32Array(scene.guest.memory.buffer, mine, 4)
  scene.guest.change = (_, at) => {
    if (at === mine + 12) change(list)
  }
  scene.make(`${WASI}.fd_write`, WRITE_END, mine, 2, OUT)
  return scene.drain()
}
test("nothing that another program wrote before goes along when a list shrinks meanwhile", () => {
  const bytes = changedList((list) => void (list[1] = list[3] = 1))
  expect(bytes.length).toBeGreaterThan(0)
  expect(bytes).not.toContain(0x5e)
})
test("a list that grows meanwhile is written as it was", () => {
  expect(changedList((list) => void (list[1] = list[3] = 60_000)).length).toBe(2000)
})

test("a write whose list shrinks while it waits ends with what it has written", () => {
  const scene = new Scene()
  scene.pipe()
  const { seat } = scene.world
  scene.guest.change = undefined
  const list = scene.words(0x1000, 0x17000)
  expect(scene.call(`${WASI}.fd_write`, WRITE_END, list, 1, OUT)).toBe(BLOCK)
  const { progress } = seat
  expect(progress).toBeGreaterThan(0)
  for (const length of [0, 1, progress]) {
    seat.progress = progress
    new Int32Array(scene.guest.memory.buffer, list, 2)[1] = length
    expect(scene.call(`${WASI}.fd_write`, WRITE_END, list, 1, OUT)).toBe(0)
    expect([seat.progress, scene.out()]).toEqual([0, progress])
  }
})

const ALL_RIGHTS = 0x42n
for (const [name, path] of [
  ["short", "/open/new-file"],
  ["long", `/open/${"n".repeat(200)}`],
] as const) {
  test(`open makes the file that a ${name} path named, and stat finds that one`, () => {
    const scene = new Scene()
    const before = scene.names("/open")
    const open = (): number =>
      scene.call(
        `${FS}.path_open_mode`,
        CWD,
        1,
        scene.text(path),
        path.length,
        1,
        ALL_RIGHTS,
        0n,
        0,
        0o644,
        OUT,
      )
    expect(open()).toBe(0)
    expect(scene.names("/open")).toEqual(before.concat(path.slice("/open/".length)).toSorted())
    expect(
      scene.call(`${FS}.path_filestat_ext`, CWD, 1, scene.text(path), path.length, OUT, 96),
    ).toBe(0)
    expect(open()).toBe(0)
    expect(scene.names("/open").length).toBe(before.length + 1)
    expect(scene.faults()).toEqual([])
  })
}
test("what one program has looked up while it changed the path is not what another one finds there", () => {
  const scene = new Scene()
  const {
    world: {
      calls: { fast },
      five,
      guest: quiet,
      files,
      seat,
    },
    guest,
  } = scene
  const at = scene.text("/open/a00/file")
  quiet.memory.grow(1)
  let made = 0
  /** The path is one, then another one from its `first` read to its `last`, then the first one again. */
  const between = (first: number, last: number): void => {
    const number = String(made++).padStart(2, "0")
    const [mine, other] = [`/open/a${number}/file`, `/open/b${number}/file`]
    files.putNow(mine, new Uint8Array(1))
    files.putNow(other, new Uint8Array(2))
    writeByteString(mine, guest.own, at)
    let reads = 0
    guest.change = (own, from) => {
      if (from < at || from >= at + mine.length) return
      reads++
      writeByteString(reads >= first && reads < last ? other : mine, own, at)
    }
    fast.stat(
      seat.proc.slot,
      guest.view,
      guest.bytes.length,
      guest.isShared,
      CWD,
      0,
      1,
      at,
      mine.length,
      OUT,
      96,
    )
    // Another program here, which does nothing of that kind, asks for the first one.
    writeByteString(mine, quiet.bytes, at)
    expect(five.stat(CWD, 1, at, mine.length, OUT, 96)).toBe(0)
    expect([mine, first, last, quiet.view.getUint32(OUT + 32, true)]).toEqual([
      mine,
      first,
      last,
      1,
    ])
  }
  for (let first = 1; first < 14; first++)
    for (const reads of [1, 3, 5, 9, 14]) between(first, first + reads)
})

const PATHS: readonly (readonly [
  name: string,
  args: (scene: Scene, path: (text: string) => [number, number]) => (number | bigint)[],
  result?: number,
])[] = [
  [`${WASI}.path_create_directory`, (_, path) => [CWD, ...path("/open/made")]],
  [`${WASI}.path_filestat_get`, (_, path) => [CWD, 1, ...path("/etc/passwd"), OUT]],
  [`${WASI}.path_filestat_set_times`, (_, path) => [CWD, 1, ...path("/etc/passwd"), 1n, 1n, 5]],
  [`${WASI}.path_link`, (_, path) => [CWD, 0, ...path("/open/a"), CWD, ...path("/open/linked")]],
  [`${WASI}.path_open`, (_, path) => [CWD, 1, ...path("/etc/passwd"), 0, 2n, 0n, 0, OUT]],
  [`${WASI}.path_readlink`, (_, path) => [CWD, ...path("/l1"), OUT, 100, OUT + 200]],
  [`${WASI}.path_remove_directory`, (_, path) => [CWD, ...path("/list")], 55],
  [`${WASI}.path_rename`, (_, path) => [CWD, ...path("/open/a"), CWD, ...path("/open/renamed")]],
  [`${WASI}.path_symlink`, (_, path) => [...path("/etc/passwd"), CWD, ...path("/open/symlink")]],
  [`${WASI}.path_unlink_file`, (_, path) => [CWD, ...path("/open/b")]],
  [`${FS}.chdir`, (_, path) => path("/home")],
  [`${FS}.path_access`, (_, path) => [CWD, ...path("/etc/passwd"), 4, 1]],
  [`${FS}.path_create_directory_mode`, (_, path) => [CWD, ...path("/open/made"), 0o755]],
  [`${FS}.path_filestat_set_mode`, (_, path) => [CWD, ...path("/etc/passwd"), 1, 0o600]],
  [`${FS}.path_statfs`, (_, path) => [CWD, 1, ...path("/etc/passwd"), OUT, 88]],
  [`${FS}.path_truncate`, (_, path) => [CWD, ...path("/etc/passwd"), 5n]],
  [`${FS}.path_mkfifo`, (_, path) => [CWD, ...path("/open/fifo"), 0o644]],
  [
    `${FS}.inotify_add_watch`,
    (scene, path) => [scene.call(`${FS}.inotify_init1`, 0), ...path("/open"), 0xfff],
    1,
  ],
  [`${PROC}.exec_access`, (_, path) => [...path("tool"), ...path("/bin")]],
]
test("each call with a path uses the one that was there", () => {
  for (const [name, args, result = 0] of PATHS) {
    const scene = new Scene()
    const given = args(scene, (text) => [scene.text(text), text.length])
    const answer = scene.call(name, ...given)
    expect([name, answer]).toEqual([name, result])
    expect([name, scene.faults()]).toEqual([name, []])
  }
})
test("of a path longer than any may be no more is read than of the longest, and it is refused", () => {
  const scene = new Scene()
  scene.guest.change = undefined
  scene.guest.own.fill(0x61, 64, OUT)
  const NAMETOOLONG = 37
  for (const [name, args] of PATHS) {
    let paths = 0
    const given = args(scene, () => [++paths * 0x2000, 0x10000])
    const answer = Math.abs(scene.call(name, ...given))
    // This one says only whether there is such a file.
    if (!name.endsWith("exec_access")) expect([name, answer]).toEqual([name, NAMETOOLONG])
    expect([name, scene.guest.noticed <= paths * PATH_MAX]).toEqual([name, true])
  }
})

test("a program is started as the request said when it was read", () => {
  const SETPGROUP = 2
  const SETSID = 128
  const scene = new Scene()
  const { guest } = scene
  const list = (...texts: string[]): number =>
    scene.words(...texts.map((text) => scene.text(text)), 0)
  const action = (next: number, kind: FileActionKind, fd: number, path = ""): number => {
    const bytes = new Uint8Array(28 + path.length + 1)
    new Int32Array(bytes.buffer, 0, 7).set([next, 0, kind, fd, 0, 0, 0o644])
    writeByteString(path, bytes, 28)
    return scene.bytes(bytes)
  }
  const actions = action(
    action(0, FileActionKind.OPEN, 1, "/tmp/out"),
    FileActionKind.CHDIR,
    0,
    "/home",
  )
  const record = scene.words(
    scene.text("tool"),
    list("tool", "", "x"),
    list("A=1"),
    scene.text("/bin:/usr/bin"),
    actions,
    scene.longs(1n),
    scene.longs(2n),
    SETPGROUP | SETSID,
    7,
  )
  guest.begin()
  const asked = readAnySpawn(guest, record, 36, () => false)
  expect(guest.twice.size).toBe(0)
  const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes)
  const { argv, environ, ...rest } = asked as {
    argv: { bytes: Uint8Array }
    environ: { bytes: Uint8Array }
  }
  expect([text(argv.bytes), text(environ.bytes)]).toEqual(["tool\0\0x\0", "A=1\0"])
  expect(rest).toMatchObject({
    executable: "tool",
    search: "/bin:/usr/bin",
    signalMask: 1n,
    signalDefault: 2n,
    beginsSession: true,
    group: 7,
    fileActions: [{ path: "/tmp/out", fd: 1 }, { path: "/home" }],
  })
  const json = JSON.stringify({
    executable: "/bin/tool",
    argv: ["tool"],
    env: { A: "1" },
    cwd: "/",
    exactDescriptors: true,
  })
  const at = scene.text(json)
  guest.begin()
  expect(readAnyExec(guest, at, json.length)).toMatchObject({ executable: "/bin/tool" })
  expect(guest.twice.size).toBe(0)
})

test("poll answers what it was asked", () => {
  const scene = new Scene()
  scene.pipe()
  const { calls, seat } = scene.world
  calls.write(seat.proc, WRITE_END, new Uint8Array(3))
  const asks = new Uint8Array(3 * 48)
  const view = new DataView(asks.buffer)
  // A clock, a pipe to read and one to write.
  for (const [i, [tag, fd]] of [
    [0, 1],
    [1, READ_END],
    [2, WRITE_END],
  ].entries()) {
    view.setBigUint64(i * 48, BigInt(100 + i), true)
    view.setUint8(i * 48 + 8, tag!)
    view.setUint32(i * 48 + 16, fd!, true)
  }
  view.setBigUint64(24, 1_000_000_000n, true)
  const poll = (name: string, ...more: number[]): void => {
    expect(scene.call(name, scene.bytes(asks), OUT, 3, OUT + 1000, ...more)).toBe(0)
    const events = new DataView(scene.guest.memory.buffer, OUT)
    expect(events.getUint32(1000, true)).toBe(WRITES)
    expect([0, 32].map((at) => [events.getBigUint64(at, true), events.getUint8(at + 10)])).toEqual([
      [101n, 1],
      [102n, 2],
    ])
  }
  poll(`${WASI}.poll_oneoff`)
  poll(`${PROC}.ppoll`, scene.longs(0n))
})

test("reads and writes in pieces, at a place too", () => {
  const scene = new Scene()
  const fd = scene.open("/open/a", Access.READ | Access.WRITE)
  const list = (): number => scene.words(OUT + 100, 10, OUT + 200, 20)
  for (const [name, ...more] of [
    [`${WASI}.fd_write`],
    [`${WASI}.fd_pwrite`, 5n],
    [`${WASI}.fd_read`],
    [`${WASI}.fd_pread`, 5n],
  ] as const) {
    expect([name, scene.call(name, fd, list(), 2, ...more, OUT)]).toEqual([name, 0])
    expect(scene.out()).toBe(30)
  }
  expect(scene.call(`${WASI}.fd_write`, fd, 0x1fffc, 2, OUT)).toBe(EFAULT)
})

/** Says when a read is about to copy pages to it, and whether a secret was among them. */
class Awaited extends Uint8Array<ArrayBufferLike> {
  before: (() => void) | undefined
  hadSecret = false
  override set(source: ArrayLike<number>, at?: number): void {
    const { before } = this
    this.before = undefined
    before?.()
    this.hadSecret ||= Array.from(source).includes(SECRET)
    super.set(source, at)
  }
}
const SECRET = 0x5e
/** A file of two pages, and another Worker with a program that may use them for something else. */
function twoWorkers() {
  const {
    world: { files, kernel, tasks, at },
  } = new Scene()
  const other = newWorker(kernel.words.buffer as SharedArrayBuffer, at, OTHER, tasks)
  files.putNow("/open/pages", new Uint8Array(PAGE * 2).fill(1))
  const handle = files.open(ROOT_INO, "/open/pages", OpenFlag.READ | OpenFlag.WRITE, 0)
  return { files, other, handle }
}
test("a read that was disturbed leaves no bytes of another file behind", () => {
  const { files, other, handle } = twoWorkers()
  const into = new Awaited(new ArrayBuffer(PAGE * 2))
  into.before = () => {
    // The second page is free then, and the next file gets it.
    other.files.truncate(handle, 10)
    other.files.putNow("/home/v/other", new Uint8Array(PAGE).fill(SECRET))
  }
  expect(files.read(handle, into, 0)).toBe(10)
  expect(into.hadSecret).toBe(true)
  expect(Array.from(into.subarray(0, 10))).toEqual(Array.from({ length: 10 }, () => 1))
  expect(into.includes(SECRET)).toBe(false)
})
test("nobody changes a file while it is copied to where others can look", () => {
  const { files, other, handle } = twoWorkers()
  const into = new Awaited(new ArrayBuffer(PAGE * 2))
  let isHeld = false
  other.kernel.mutex.mayPark = false
  into.before = () => {
    expect(() => other.kernel.mutex.take()).toThrow(LockTaken)
    isHeld = true
  }
  expect(files.readWatched(handle, into, 0)).toBe(PAGE * 2)
  expect(isHeld).toBe(true)
})

/** Calls with a record of a fixed size. */
const RECORDS: readonly (readonly [
  name: string,
  args: (scene: Scene) => (number | bigint)[],
  result?: number,
])[] = [
  [`${PROC}.prlimit`, (s) => [0, 7, s.longs(20n, 64n), OUT]],
  [`${PROC}.signal_mask`, (s) => [0, s.longs(1n << 14n), OUT]],
  [`${PROC}.sigsuspend`, (s) => [s.longs(0n), 8], BLOCK],
  [`${PROC}.clock_nanosleep`, (s) => [1, 0, s.longs(1n, 0n), 0], BLOCK],
  [`${PROC}.itimer_set`, (s) => [0, s.longs(0n, 0n, 5n, 0n), OUT]],
  [`${PROC}.sigtimedwait`, (s) => [s.longs(1n), OUT, 0, s.longs(5n, 5n)], BLOCK],
  [
    `${PROC}.timerfd_settime`,
    (s) => [s.call(`${PROC}.timerfd_create`, 1, 0), 0, s.longs(1n, 1n, 2n, 2n), OUT],
  ],
  [`${PROC}.signalfd`, (s) => [-1, s.longs(1n), 0]],
  [
    `${PROC}.epoll_ctl`,
    (s) => {
      s.pipe()
      return [s.call(`${PROC}.epoll_create1`, 0), 1, READ_END, s.longs(1n, 7n)]
    },
  ],
  [
    `${PROC}.epoll_pwait`,
    (s) => [s.call(`${PROC}.epoll_create1`, 0), OUT, 4, -1n, s.longs(0n), OUT + 500],
    BLOCK,
  ],
  [`${PROC}.poll`, (s) => [s.words(6, 1, 0, 0), 1, 0, OUT], 1],
]
test("each call with a record uses the one that was there", () => {
  for (const [name, args, result = 0] of RECORDS) {
    const scene = new Scene()
    const given = args(scene)
    expect([name, scene.call(name, ...given)]).toEqual([name, result])
    expect([name, scene.faults()]).toEqual([name, []])
  }
})
test("times that are none are refused", () => {
  const scene = new Scene()
  const EINVAL = 28
  const timer = scene.call(`${PROC}.timerfd_create`, 1, 0)
  for (const spec of [
    [-1n, 0n, 0n, 0n],
    [0n, -1n, 0n, 0n],
    [0n, 1_000_000_000n, 0n, 0n],
    [0n, 0n, -1n, 0n],
    [0n, 0n, 0n, 1_000_000_000n],
  ])
    expect(scene.call(`${PROC}.timerfd_settime`, timer, 0, scene.longs(...spec), 0)).toBe(-EINVAL)
  expect(scene.call(`${PROC}.sigtimedwait`, scene.longs(1n), OUT, 0, scene.longs(-1n, 0n))).toBe(
    -EINVAL,
  )
})

test("a terminal takes the settings that were there", () => {
  const scene = new Scene()
  const master = scene.call(`${PROC}.tty_openpt`, 0, OUT) === 0 ? scene.out() : -1
  const [TCGETS, TCSETS, SET_SIZE, SET_LOCK] = [0x5401, 0x5402, 0x5414, 0x4004_5431]
  expect(scene.call(`${PROC}.tty_ioctl`, master, TCGETS, OUT)).toBe(0)
  const settings = scene.guest.own.slice(OUT, OUT + 60)
  expect(scene.call(`${PROC}.tty_ioctl`, master, TCSETS, scene.bytes(settings))).toBe(0)
  expect(scene.call(`${PROC}.tty_ioctl`, master, SET_SIZE, scene.words(0x0050_0019, 0))).toBe(0)
  expect(scene.call(`${PROC}.tty_ioctl`, master, SET_LOCK, scene.words(0))).toBe(0)
  scene.guest.change = undefined
  expect(scene.call(`${PROC}.tty_ioctl`, master, TCGETS, OUT + 100)).toBe(0)
  expect(scene.guest.own.slice(OUT + 100, OUT + 160)).toEqual(settings)
})

const INET = 1
const UNIX = 3
const [STREAM, DATAGRAM] = [1, 2]
const address = (...bytes: number[]): Uint8Array => new Uint8Array(bytes)
test("sockets go where the address said", () => {
  const scene = new Scene()
  const socket = (domain: number, type: number): number => {
    expect(scene.call(`${NET}.socket`, domain, type, 0, OUT)).toBe(0)
    return scene.out()
  }
  const local = address(INET, 0x20, 0x01, 127, 0, 0, 1)
  const [listener, client, datagram] = [
    socket(INET, STREAM),
    socket(INET, STREAM),
    socket(INET, DATAGRAM),
  ]
  expect(scene.call(`${NET}.bind`, listener, scene.bytes(local), local.length)).toBe(0)
  expect(scene.call(`${NET}.listen`, listener, 5)).toBe(0)
  expect(scene.call(`${NET}.connect`, client, scene.bytes(local), local.length)).toBe(0)
  expect(scene.call(`${NET}.accept4`, listener, OUT + 100, scene.words(100), 0, OUT)).toBe(0)
  expect(scene.call(`${NET}.setsockopt`, client, 1, 9, scene.words(1), 4)).toBe(0)
  expect(scene.call(`${NET}.setsockopt`, client, 1, 20, scene.longs(1n, 0n), 16)).toBe(0)
  expect(scene.call(`${NET}.setsockopt`, client, 1, 13, scene.words(1, 0), 8)).toBe(0)
  expect(scene.call(`${NET}.getsockopt`, client, 1, 9, OUT + 100, scene.words(4))).toBe(0)
  expect(scene.call(`${NET}.getsockname`, client, OUT + 100, scene.words(100))).toBe(0)
  expect(scene.call(`${NET}.send`, client, scene.text("hello"), 5, 0, OUT)).toBe(0)
  expect(
    scene.call(
      `${NET}.sendto`,
      datagram,
      scene.text("hello"),
      5,
      0,
      scene.bytes(local),
      local.length,
      OUT,
    ),
  ).toBe(0)
  const named = Uint8Array.from("\x03/open/socket", (char) => char.charCodeAt(0))
  expect(scene.call(`${NET}.bind`, socket(UNIX, STREAM), scene.bytes(named), named.length)).toBe(0)
  expect(scene.names("/open")).toContain("socket")
  scene.guest.change = undefined
  expect(scene.call(`${NET}.connect`, client, 64, 0x10000)).toBe(37)
  expect(scene.call(`${NET}.connect`, client, 64, -61)).toBe(EFAULT)
  expect(scene.faults()).toEqual([])
})

test("what comes through sockets is what was sent, by every call", () => {
  const scene = new Scene()
  const { guest } = scene
  const descriptors = (name: string, ...args: number[]): number[] => {
    expect(scene.call(`${NET}.${name}`, ...args, OUT)).toBe(0)
    return [scene.out(), scene.out(1)]
  }
  const receivedBy = ([name, fd, ...rest]: readonly [
    name: string,
    fd: number,
    ...rest: number[],
  ]): string => {
    const into = OUT + 0x100
    guest.own.fill(0, into, into + 5)
    expect([name, scene.call(`${NET}.${name}`, fd, into, 5, 0, ...rest)]).toEqual([name, 0])
    return new TextDecoder().decode(guest.own.slice(into, into + 5))
  }
  const [here, there] = descriptors("socketpair", UNIX, STREAM, 0) as [number, number]
  for (const receive of [
    ["recv", there, OUT],
    ["recvfrom", there, 0, 0, OUT, 0],
    ["recvmsg", there, 0, 0, 0, 0, OUT, 0, 0],
  ] as const) {
    expect(scene.call(`${NET}.sendmsg`, here, scene.text("hello"), 5, 0, 0, 0, 0, 0, OUT)).toBe(0)
    expect(receivedBy(receive)).toBe("hello")
  }
  const to = address(INET, 0x20, 0x02, 127, 0, 0, 1)
  const [inbox, sender] = [
    descriptors("socket", INET, DATAGRAM, 0)[0]!,
    descriptors("socket", INET, DATAGRAM, 0)[0]!,
  ]
  expect(scene.call(`${NET}.bind`, inbox, scene.bytes(to), to.length)).toBe(0)
  for (const receive of [
    ["recvfrom", inbox, OUT + 0x200, scene.words(100), OUT, 0],
    ["recvmsg", inbox, OUT + 0x200, scene.words(100), 0, 0, OUT, 0, 0],
  ] as const) {
    expect(
      scene.call(
        `${NET}.sendmsg`,
        sender,
        scene.text("hello"),
        5,
        0,
        scene.bytes(to),
        to.length,
        0,
        0,
        OUT,
      ),
    ).toBe(0)
    expect(receivedBy(receive)).toBe("hello")
  }
  expect(scene.call(`${NET}.getpeername`, here, OUT, scene.words(100))).toBe(0)
  expect(scene.call(`${NET}.shutdown`, here, 3)).toBe(0)
  expect(scene.faults()).toEqual([])
})
test("locks, timers, events and random bytes", () => {
  const scene = new Scene()
  const file = scene.open("/open/a", Access.READ | Access.WRITE)
  const [EXCLUSIVE, SET, WRITE] = [2, 1, 1]
  expect(scene.call(`${FS}.fd_flock`, file, EXCLUSIVE)).toBe(0)
  expect(scene.call(`${FS}.fd_lock`, file, SET, WRITE, 0, 0n, 10n, OUT)).toBe(0)
  expect(scene.call(`${PROC}.eventfd`, 3, 0)).toBeGreaterThan(0)
  expect(
    scene.call(`${PROC}.timerfd_gettime`, scene.call(`${PROC}.timerfd_create`, 1, 0), OUT),
  ).toBe(0)
  expect(scene.call(`${WASI}.random_get`, OUT, 100)).toBe(0)
  expect(scene.faults()).toEqual([])
})

test("bytes for a terminal and for the name of a process are taken once", () => {
  const scene = new Scene()
  const master = scene.call(`${PROC}.tty_openpt`, 0, OUT) === 0 ? scene.out() : -1
  const text = "some\ttext\nand \x1b[1m more\r\n"
  const list = (): number => scene.words(scene.text(text), text.length)
  expect(scene.call(`${WASI}.fd_write`, master, list(), 1, OUT)).toBe(0)
  const own = scene.open("/proc/self/comm")
  if (own >= 0) expect(scene.call(`${WASI}.fd_write`, own, list(), 1, OUT)).toBe(0)
})
/** Arguments for a call. `pointers` says what goes in for one that leads to memory, and for the length behind it. */
function argumentsFor(
  { parts, wide }: Shape,
  first: number,
  pointers: (kind: Kind, i: number) => readonly number[],
): (number | bigint)[] {
  const args: (number | bigint)[] = wide.map((isWide) => (isWide ? 1n : 1))
  if (!wide[0]) args[0] = first
  for (const { kind, at } of parts)
    for (const [i, value] of pointers(kind, at).entries()) args[at + i] = value
  return args
}
test("no other call reads its memory twice, whatever is in it", () => {
  const scene = new Scene()
  const { guest } = scene
  // The last one has a case of its own, because its shape doesn't say which arguments are pointers.
  const others = new Set(["proc_exit", "__waffle_fatal", "fd_close", "fd_renumber", "ppoll"])
  for (const name of NAMES) {
    const [, field] = name.split(".")
    const shape = SHAPES.get(name)
    if (!shape || others.has(field!)) continue
    guest.own.fill(0, 64, OUT)
    for (let i = 0; i < shape.wide.length; i++) guest.own.fill(0x61, 64 + i * 64, 80 + i * 64)
    // What a call reads twice because two of its arguments are the same is no mistake, so each has a place of its own.
    const args = argumentsFor(shape, 1, (kind, i) => {
      const [from, to] = [64 + i * 64, OUT + i * 128]
      return [[], [], [from], [from, 16], [to, 100], [to, 100], [to, from]][kind]!
    })
    scene.call(name, ...args)
    expect([name, scene.faults()]).toEqual([name, []])
    scene.world.seat.progress = 0
    scene.world.seat.deadline = -1
  }
})
/** Addresses that are not all inside the memory for a result of four bytes. */
const OUTSIDE = [0x1ffff, 0x20000, 0x7fffffff, -4, -1]
test("no call throws because of an address, whether it reads or writes there", () => {
  const scene = new Scene()
  const { seat } = scene.world
  const file = scene.open("/open/a", Access.READ | Access.WRITE)
  const ending = new Set(["proc_exit", "__waffle_fatal", "fd_close", "fd_renumber"])
  const threw = new Set<string>()
  for (const [name, shape] of SHAPES) {
    if (!NAMES.includes(name) || ending.has(name.split(".")[1]!)) continue
    for (const at of OUTSIDE) {
      const args = argumentsFor(
        shape,
        file,
        (kind) => [[], [], [at], [at, 16], [at, 100], [at, 100], [at, at]][kind]!,
      )
      try {
        scene.make(name, ...args)
      } catch (error) {
        threw.add(`${name}: ${String(error)}`)
      }
      seat.progress = 0
      seat.deadline = -1
    }
  }
  expect(Array.from(threw)).toEqual([])
})
test("a call that has no place for its result says so", () => {
  const scene = new Scene()
  const file = scene.open("/open/a", Access.READ | Access.WRITE)
  const directory = scene.open("/open")
  const list = scene.words(OUT, 4)
  const calls: readonly (readonly [name: string, args: (out: number) => (number | bigint)[]])[] = [
    ["args_sizes_get", (out) => [OUT, out]],
    ["args_sizes_get", (out) => [out, OUT]],
    ["environ_sizes_get", (out) => [OUT, out]],
    ["clock_time_get", (out) => [0, 0n, out]],
    ["clock_time_get", (out) => [2, 0n, out]],
    ["fd_write", (out) => [file, list, 1, out]],
    ["fd_pwrite", (out) => [file, list, 1, 0n, out]],
    ["fd_read", (out) => [file, list, 1, out]],
    ["fd_pread", (out) => [file, list, 1, 0n, out]],
    ["fd_seek", (out) => [file, 0n, 0, out]],
    ["fd_tell", (out) => [file, out]],
    ["fd_fdstat_get", (out) => [file, out]],
    ["fd_readdir", (out) => [directory, OUT, 100, 0n, out]],
    ["poll_oneoff", (out) => [scene.bytes(new Uint8Array(48)), OUT, 1, out]],
  ]
  for (const [name, args] of calls)
    for (const out of OUTSIDE)
      expect([name, out, scene.make(`${WASI}.${name}`, ...args(out))]).toEqual([name, out, EFAULT])
})
test("the calls whose errors are negative say it too, and so does one with a bad place for its answer", () => {
  const scene = new Scene()
  const { guest, world } = scene
  guest.change = undefined
  const { calls, seat } = world
  expect(calls.symlink(seat.proc, "a target", CWD, "/open/link")).toBe(0)
  const link = scene.text("/open/link")
  const NOFILE = 7
  // Each of these reads or writes 4 bytes at least.
  const answers: readonly (readonly [name: string, errno: number, ...args: number[]])[] =
    OUTSIDE.flatMap((bad) => [
      [`${PROC}.clock_nanosleep`, -EFAULT, 1, 0, bad, 0],
      [`${PROC}.prlimit`, -EFAULT, 0, NOFILE, bad, 0],
      [`${PROC}.prlimit`, -EFAULT, 0, NOFILE, 0, bad],
      [`${PROC}.itimer_set`, -EFAULT, 0, bad, 0],
      [`${PROC}.itimer_set`, -EFAULT, 0, scene.longs(0n, 0n, 0n, 0n), bad],
      [`${WASI}.poll_oneoff`, EFAULT, bad, OUT, 1, OUT + 100],
      [`${WASI}.poll_oneoff`, EFAULT, scene.bytes(new Uint8Array(48)), bad, 1, OUT + 100],
      [`${WASI}.path_readlink`, EFAULT, CWD, link, "/open/link".length, bad, 8, OUT],
    ])
  for (const [name, errno, ...args] of answers)
    expect([name, args, scene.make(name, ...args)]).toEqual([name, args, errno])
})
test("nothing goes into a pipe or comes out of it when a piece of the list is outside the memory", () => {
  const scene = new Scene()
  scene.pipe()
  scene.guest.change = undefined
  const text = scene.text("abc")
  for (const bad of OUTSIDE) {
    expect(scene.make(`${WASI}.fd_write`, WRITE_END, scene.words(text, 3, bad, 4), 2, OUT)).toBe(
      EFAULT,
    )
    expect(scene.drain().length).toBe(0)
  }
  expect(scene.make(`${WASI}.fd_write`, WRITE_END, scene.words(text, 3), 1, OUT)).toBe(0)
  for (const bad of OUTSIDE)
    expect(scene.make(`${WASI}.fd_read`, READ_END, scene.words(bad, 4), 1, OUT)).toBe(EFAULT)
  expect(new TextDecoder().decode(scene.drain())).toBe("abc")
})
