/** A start runs the file that it has opened, whatever others do with names and files meanwhile. */
import { afterAll, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { BLOCK } from "../../../kernel/abi/calls.ts"
import { ETXTBSY, WaitOption } from "../../../kernel/abi/wire.ts"
import { Pending } from "../../../kernel/late/pending.ts"
import { isSameSource, sourceOf } from "../../../kernel/late/source.ts"
import { compile } from "../../../kernel/worker/compile.ts"
import { type HostOptions, Spread } from "../../../kernel/worker/options.ts"
import { SuspendHost } from "../../../kernel/worker/suspend-host.ts"
import { I32, Op, VOID } from "../../../kernel/worker/wasm-code.ts"
import { rewriteInterruptsOwned } from "../../../interrupt/rewriter-internal.ts"
import { bootWith } from "../check.ts"
import {
  appCount,
  auditFiles,
  endApp,
  Errno,
  Files,
  HandleField,
  Head,
  Kernel,
  newStat,
  NONE,
  OpenFlag,
  PAGE_OWNER,
  ROOT_INO,
  Signal,
  signaled,
  SOURCE_WORDS,
  startErrnoOf,
} from "../core.ts"
import { SCRATCH } from "../places.ts"
import { build, call, constant, DROP, type Func, type Import } from "../worker/module.ts"
import { type Page, pageOn } from "./page.ts"

const HANG_MS = 120_000
const [RUNNABLE, PRIVATE] = [0o755, 0o644]
/** The Worker of another process, which has the same files. */
const OTHER_WORKER = 3
/** Too large to be compiled at once, and to be read in one go. */
const LARGE = 300 * 1024

// Programs

const WASI = "wasi_snapshot_preview1"
const EXIT: Import = { module: WASI, name: "proc_exit", params: [I32], results: [] }
const own = (name: string, count: number): Import => ({
  module: "runtime_proc",
  name,
  params: Array.from({ length: count }, () => I32),
  results: [I32],
})
const [I32_LOAD, I32_LT_S] = [0x28, 0x48]
const bytesOf = (text: string): Uint8Array => new TextEncoder().encode(text)
const words = (...all: readonly number[]): Uint8Array => new Uint8Array(new Uint32Array(all).buffer)

/** Ends with this status. Two of them differ in their first and in their last bytes. */
const ending = (status: number, padding = LARGE): Uint8Array<ArrayBuffer> =>
  build({
    imports: [EXIT],
    functions: [{ code: constant(status).concat(call(0)), export: "_start" }],
    customs: [["padding", new Uint8Array(padding).fill(status)]],
  })
/** A record that names a program and no arguments, for `exec` and `posix_spawn`. */
enum At {
  RECORD = 0,
  STRINGS = 32,
  STATUS = 48,
  NAME = 64,
  SEARCH = 96,
}
const EXEC_BYTES = 12
const SPAWN_BYTES = 36
const starting = (
  name: string,
  imports: readonly Import[],
  func: Func,
  search?: string,
): Uint8Array<ArrayBuffer> =>
  build({
    imports: [EXIT].concat(imports),
    functions: [{ ...func, export: "_start" }],
    data: [
      {
        at: At.RECORD,
        bytes: words(At.NAME, At.STRINGS, At.STRINGS + 8, search === undefined ? 0 : At.SEARCH),
      },
      { at: At.STRINGS, bytes: words(At.NAME) },
      { at: At.NAME, bytes: bytesOf(`${name}\0`) },
      { at: At.SEARCH, bytes: bytesOf(`${search ?? ""}\0`) },
    ],
  })
/** The errno on top of the stack, with a minus sign, becomes the status. */
const failing = [Op.LOCAL_SET, 0].concat(constant(0), Op.LOCAL_GET, 0, Op.I32_SUB, call(0))
/** Goes on as another program, or ends with the errno. */
const execs = (name: string): Uint8Array<ArrayBuffer> =>
  starting(name, [own("exec", 2)], {
    locals: [I32],
    code: constant(At.RECORD).concat(constant(EXEC_BYTES), call(1), failing),
  })
const SPAWNING: Func = {
  locals: [I32],
  code: constant(At.RECORD).concat(
    constant(SPAWN_BYTES),
    call(1),
    [Op.LOCAL_TEE, 0],
    constant(0),
    [I32_LT_S, Op.IF, VOID, Op.LOCAL_GET, 0],
    failing,
    Op.END,
    constant(0),
    constant(0),
    constant(WaitOption.EXITED),
    constant(At.STATUS - 8),
    call(2),
    DROP,
    constant(At.STATUS),
    [I32_LOAD, 2, 0],
    call(0),
  ),
}
/** Ends as its child does, or with the errno when there is none. With `search` it looks for the name in those folders. */
const spawns = (name: string, search?: string): Uint8Array<ArrayBuffer> =>
  starting(name, [own("spawn", 2), own("waitid", 4)], SPAWNING, search)
const [SYSTEM, LOOKED_AT, OTHER] = [100, 101, 102]
const [ONE, TWO] = [ending(LOOKED_AT), ending(OTHER)]

const folder = await mkdtemp(`${SCRATCH}/kernel-one-file-`)
afterAll(() => rm(folder, { recursive: true }))
await Bun.write(`${folder}/system.wasm`, ending(SYSTEM))
const boot = (options: Parameters<typeof bootWith>[3] = {}): Promise<SuspendHost> =>
  bootWith(
    [{ id: "system", path: "/usr/bin/system", aliases: [] }],
    (id) => `${folder}/${id}.wasm`,
    undefined,
    { diagnostic: () => {}, ...options },
  )

test(
  "a copy of a system program whose first start was killed is compared with that program again",
  async () => {
    const { promise: isAsked, resolve } = Promise.withResolvers<void>()
    const host = await boot({ compile: () => (resolve(), new Promise(() => {})) })
    const { start, ended, kernel } = pageOn(host)
    host.files.makeDirs("/work")
    host.files.putNow("/work/copy", ending(SYSTEM), RUNNABLE)
    const { image } = host
    let compared = 0
    const indexOf = image.indexOf.bind(image)
    image.indexOf = (bytes) => (compared++, indexOf(bytes))

    const pid = start("/work/copy")
    await isAsked
    endApp(kernel, pid, Signal.KILL)
    expect(await ended()).toEqual([pid, Signal.KILL])
    expect(compared).toBe(1)

    start("/work/copy")
    while (compared === 1) await Bun.sleep(1)
    expect(compared).toBe(2)
  },
  HANG_MS,
)

// Somebody else, at every step of a start

/** What happens right before the next step. */
let between = (): void => {}
class WatchedFiles extends Files {
  /** A step inside of a change is none: nobody else can do anything then. */
  private step(): void {
    if (!this.lock.held()) between()
  }
  override stat(...given: Parameters<Files["stat"]>): number {
    this.step()
    return super.stat(...given)
  }
  override open(...given: Parameters<Files["open"]>): number {
    this.step()
    return super.open(...given)
  }
  override fstat(...given: Parameters<Files["fstat"]>): number {
    this.step()
    return super.fstat(...given)
  }
  override readAt(...given: Parameters<Files["readAt"]>): number {
    this.step()
    return super.readAt(...given)
  }
  override close(handle: number): number {
    this.step()
    return super.close(handle)
  }
}
/** Lets another Worker start every program, and starts what others give it. */
class ApartHost extends SuspendHost {
  protected override mustLeave(): boolean {
    return true
  }
}

const FILES = ["one", "two", "new", "private", "script", "other-script"]
const LINKS = ["l", "to-two", "to-private", "to-system", "first/l", "none/l"]
/** The files of one start, in a folder of their own. `l` is a link to `one`, and `first/l` one to `two`. */
async function put(files: Files, dir: string): Promise<void> {
  await files.patient(() => files.makeDirs(`${dir}/first`))
  await files.patient(() => files.makeDirs(`${dir}/none`))
  const programs = [
    ["one", ONE, RUNNABLE],
    ["two", TWO, RUNNABLE],
    ["new", TWO, RUNNABLE],
    ["private", TWO, PRIVATE],
    ["script", bytesOf("#!l\n"), RUNNABLE],
    ["other-script", bytesOf("#!two\n"), RUNNABLE],
  ] as const
  const links = [
    ["l", "one"],
    ["to-two", "two"],
    ["to-private", "private"],
    ["to-system", "/usr/bin/system"],
    ["first/l", "../two"],
  ] as const
  for (const [name, bytes, mode] of programs) await files.put(`${dir}/${name}`, bytes, mode)
  for (const [name, target] of links)
    await files.patient(() => files.symlink(target, ROOT_INO, `${dir}/${name}`))
}
/** Whatever is left of them. */
async function clear(files: Files, dir: string): Promise<void> {
  for (const name of FILES.concat(LINKS))
    await files.patient(() => files.unlink(ROOT_INO, `${dir}/${name}`))
}
interface Change {
  readonly name: string
  /** `BLOCK` when the disk has to bring something first. Then it is done again from the beginning. */
  readonly does: (files: Files, dir: string) => number
  /** How the start may end that this happens in. The first is how one ends that comes afterwards. */
  readonly ends: readonly [after: number, ...meanwhile: number[]]
  /** What `one` is afterwards. */
  readonly after: number
}
const moves = (from: string, to: string) => (files: Files, dir: string) =>
  files.rename(ROOT_INO, `${dir}/${from}`, ROOT_INO, `${dir}/${to}`)
/** Opens the file, writes over it from its beginning, and closes it. */
function overwrite(files: Files, path: string, flags: number, bytes: Uint8Array): number {
  const handle = files.open(ROOT_INO, path, OpenFlag.WRITE | flags, 0)
  if (handle < 0) return handle
  let count = 0
  for (let at = 0; at < bytes.length && count >= 0; at += count)
    count = files.write(handle, bytes.subarray(at), at)
  files.close(handle)
  return Math.min(count, 0)
}
const CHANGES: readonly Change[] = [
  {
    name: "a link leads to another program",
    does: moves("to-two", "l"),
    ends: [OTHER, LOOKED_AT],
    after: LOOKED_AT,
  },
  {
    name: "a link leads to a program of the system",
    does: moves("to-system", "l"),
    ends: [SYSTEM, LOOKED_AT],
    after: LOOKED_AT,
  },
  {
    name: "a link leads to a program that nobody may run",
    does: moves("to-private", "l"),
    ends: [Errno.ACCES, LOOKED_AT],
    after: LOOKED_AT,
  },
  {
    name: "another file gets its name",
    does: moves("new", "one"),
    ends: [OTHER, LOOKED_AT],
    after: OTHER,
  },
  {
    name: "somebody writes over the file",
    does: (files, dir) => overwrite(files, `${dir}/one`, 0, TWO),
    ends: [OTHER, LOOKED_AT, ETXTBSY],
    after: OTHER,
  },
  {
    name: "somebody empties the file",
    does: (files, dir) => overwrite(files, `${dir}/one`, OpenFlag.TRUNC, new Uint8Array(0)),
    ends: [Errno.NOEXEC, LOOKED_AT, ETXTBSY],
    after: Errno.NOEXEC,
  },
  {
    name: "the file is removed",
    does: (files, dir) => files.unlink(ROOT_INO, `${dir}/one`),
    ends: [Errno.NOENT, LOOKED_AT],
    after: Errno.NOENT,
  },
  {
    name: "nobody may run the file any more",
    does: (files, dir) => files.chmod(ROOT_INO, `${dir}/one`, PRIVATE),
    ends: [Errno.ACCES, LOOKED_AT],
    after: Errno.ACCES,
  },
]
const SCRIPT_CHANGES: readonly Change[] = [
  {
    name: "another script gets its name",
    does: moves("other-script", "script"),
    ends: [OTHER, LOOKED_AT],
    after: LOOKED_AT,
  },
  {
    name: "a program gets its name",
    does: moves("new", "script"),
    ends: [OTHER, LOOKED_AT],
    after: LOOKED_AT,
  },
]
const FIRST_CHANGE: Change = {
  name: "the one in the first folder is removed",
  does: (files, dir) => files.unlink(ROOT_INO, `${dir}/first/l`),
  ends: [LOOKED_AT],
  after: LOOKED_AT,
}
const NONE_CHANGE: Change = {
  name: "the first folder gets one too",
  does: moves("new", "none/l"),
  ends: [OTHER, LOOKED_AT],
  after: LOOKED_AT,
}
/** How many files are open, by programs or by the Worker itself. */
function openFiles({ kernel: { memory, at } }: SuspendHost): number {
  const all = new Int32Array(memory, at.base * Int32Array.BYTES_PER_ELEMENT)
  const isOpen = (_: unknown, handle: number): boolean =>
    handle > 0 && all[at.handle + handle * HandleField.WORDS + HandleField.INODE] !== 0
  return Array.from({ length: all[Head.HANDLE_HIGH]! }).filter(isOpen).length
}
interface Options extends NonNullable<Parameters<typeof bootWith>[3]> {
  /** Every program is started by another Worker than the one that was asked to. */
  readonly isApart?: boolean
}
const SOURCES = [ending(SYSTEM), ONE, TWO].map((bytes) => Buffer.from(bytes))
const ADMISSION = { admitter: async () => rewriteInterruptsOwned }
const compileChecked: HostOptions["compile"] = async (id, source, checked, signal) => {
  between()
  const compiled = await compile(id, source, ADMISSION, checked, signal)
  // Never a mixture of two, and under the number of the system's program only that one.
  if (source.length > LARGE) expect(SOURCES.some((bytes) => bytes.equals(source))).toBe(true)
  if (id !== NONE) expect(SOURCES[0]!.equals(source)).toBe(true)
  between()
  return compiled
}

/** Somebody does something in the middle of a start of the program `pid`. `BLOCK` when that has to wait. */
type Deed = (pid: number) => number
const NOTHING: Deed = () => 0
interface World extends Page {
  /** What another process has of the files. */
  readonly other: Files
  /**
   * How the program at `path` ends, when `deed` happens before step `step` of its start. `NONE` when the start has fewer
   * steps.
   */
  run(dir: string, path: string, deed: Deed, step: number): Promise<number>
  /** Nothing is left of the programs that have ended, and no file is open but those that were at the beginning. */
  isClean(): void
}
async function world({ isApart = false, ...options }: Options = {}): Promise<World> {
  const Host = isApart ? ApartHost : SuspendHost
  const host = await boot({ Files: WatchedFiles, Host, compile: compileChecked, ...options })
  const { files, kernel } = host
  const { memory, at } = kernel
  if (isApart)
    new Host(new Kernel(memory, at, 1), new WatchedFiles(memory, at, 2), host.image, {
      spread: Spread.NONE,
      askTurn: (turn) => void setImmediate(turn),
      compile: compileChecked,
      companion: () => Promise.reject(new Error("nobody forks")),
    }).open()
  await files.patient(() => files.makeDirs("/work/x"))
  for (const [name, bytes] of STARTERS) await files.put(`/work/${name}`, bytes, RUNNABLE)
  const other = new Files(memory, at, OTHER_WORKER)
  const page = pageOn(host)
  const run = async (dir: string, path: string, deed: Deed, step: number): Promise<number> => {
    let [left, result, pid] = [step, BLOCK, NONE]
    between = () => {
      if (left-- > 0 || result !== BLOCK) return
      other.waiter = page.self
      result = other.waited(deed(pid))
    }
    pid = page.start(path, { cwd: dir })
    const [, status] = await page.ended()
    while (appCount(page.kernel, pid) > 0) await Bun.sleep(1)
    between = () => {}
    if (left >= 0) return NONE
    if (result === BLOCK) result = await other.patient(() => deed(pid))
    expect(result).toBeGreaterThanOrEqual(0)
    return startErrnoOf(status) || (status === signaled(Signal.KILL) ? Signal.KILL : status >> 8)
  }
  // The programs that start others are compiled then, and take no steps for that.
  await put(files, "/work/before")
  for (const [name, , end] of STARTERS)
    expect(await run("/work/before", `/work/${name}`, NOTHING, 0)).toBe(end)
  const opened = openFiles(host)
  const isClean = (): void => {
    const wrong = auditFiles(host.kernel, files).concat(host.kernel.audit(), page.kernel.audit())
    expect(wrong).toEqual([])
    expect(openFiles(host)).toBe(opened)
  }
  return { ...page, other, run, isClean }
}

/** Programs that start another one, and how that ends. */
const STARTERS = [
  ["execs", execs("l"), LOOKED_AT],
  ["spawns", spawns("l"), LOOKED_AT],
  ["execs-script", execs("script"), LOOKED_AT],
  ["spawns-script", spawns("script"), LOOKED_AT],
  ["spawns-first", spawns("l", "first:"), OTHER],
  ["spawns-second", spawns("l", "none:"), LOOKED_AT],
] as const
const COMMAND = ["a command of the page", "l"] as const
const EXECS = ["a program that execs", "/work/execs"] as const
const SPAWNS = ["a program that spawns", "/work/spawns"] as const
const SCRIPT = ["a script", "script"] as const
const EXECS_SCRIPT = ["a program that execs a script", "/work/execs-script"] as const
const SPAWNS_FIRST = ["a program that spawns from the first folder", "/work/spawns-first"] as const
const SPAWNS_SECOND = [
  "a program that spawns from the second folder",
  "/work/spawns-second",
] as const
const SPAWNS_SCRIPT = ["a program that spawns a script", "/work/spawns-script"] as const
type Start = readonly [start: string, path: string]
type Row = [start: string, change: string, path: string, does: Change]
const rowsOf = (starts: readonly Start[], changes: readonly Change[]): Row[] =>
  starts.flatMap(([start, path]) =>
    changes.map((change): Row => [start, change.name, path, change]),
  )

/** Starts `path` again and again, and each time `change` happens one step later. Answers how those starts ended. */
async function everyStep(options: Options, path: string, change: Change): Promise<Set<number>> {
  const { host, other, run, isClean } = await world(options)
  const ends = new Set<number>()
  for (let step = 0; ; step++) {
    const dir = `/work/${step}`
    await put(host.files, dir)
    const end = await run(dir, path, () => change.does(other, dir), step)
    if (end === NONE) return ends
    ends.add(end)
    // Whatever that start has made of it, each file is still what it is, and so is the system's.
    expect(await run(dir, `${dir}/one`, NOTHING, 0)).toBe(change.after)
    expect(await run(dir, `${dir}/two`, NOTHING, 0)).toBe(OTHER)
    expect(await run(dir, "/usr/bin/system", NOTHING, 0)).toBe(SYSTEM)
    await clear(host.files, dir)
    isClean()
  }
}

test.each(rowsOf([COMMAND, EXECS, SCRIPT, EXECS_SCRIPT], CHANGES))(
  "%s, and at any step %s",
  async (...[, , path, change]) => {
    expect(await everyStep({}, path, change)).toEqual(new Set(change.ends))
  },
  HANG_MS,
)
const MOVES = rowsOf([SCRIPT, EXECS_SCRIPT, SPAWNS_SCRIPT], SCRIPT_CHANGES).concat(
  rowsOf([SPAWNS_SECOND], [NONE_CHANGE]),
)
test.each(MOVES)(
  "%s, and at any step %s",
  async (...[, , path, change]) => {
    expect(await everyStep({}, path, change)).toEqual(new Set(change.ends))
  },
  HANG_MS,
)
// The parent has the program compiled before there is a child, which then looks again. So nothing is left to read after its last look.
const LAST_LOOKS = rowsOf([SPAWNS, SPAWNS_SECOND, SPAWNS_SCRIPT], CHANGES).concat(
  rowsOf([SPAWNS_FIRST], [FIRST_CHANGE]),
)
test.each(LAST_LOOKS)(
  "%s, and at any step %s",
  async (...[, , path, change]) => {
    expect(await everyStep({}, path, change)).toEqual(new Set([change.ends[0]]))
  },
  HANG_MS,
)
// The old program is gone when another Worker finds that somebody has written to the file, so nobody can be told.
test.each(rowsOf([EXECS, SPAWNS], CHANGES))(
  "%s, which another Worker starts, and at any step %s",
  async (...[, , path, change]) => {
    const isWritten = change.ends.includes(ETXTBSY)
    const allowed = change.ends.concat(isWritten ? Signal.KILL : [])
    const seen = await everyStep({ isApart: true }, path, change)
    expect(allowed).toEqual(expect.arrayContaining(Array.from(seen)))
    expect(seen.has(isWritten ? Signal.KILL : LOOKED_AT)).toBe(true)
  },
  HANG_MS,
)
// Its answers come after a turn of the event loop, and the programs wait for them. So there are more steps, and not always the same.
test.each(rowsOf([EXECS, SPAWNS_SECOND, SPAWNS_SCRIPT], CHANGES))(
  "%s from a disk that forgets, and at any step %s",
  async (...[, , path, change]) => {
    const seen = await everyStep({ disk: true }, path, change)
    expect(change.ends).toEqual(expect.arrayContaining(Array.from(seen)))
  },
  HANG_MS,
)

const PLACES: readonly (readonly [where: string, options: Options])[] = [
  ["here", {}],
  ["from a disk that forgets", { disk: true }],
  ["in another Worker", { isApart: true }],
]
const KILLED = [COMMAND, EXECS, SPAWNS_SCRIPT].flatMap(([start, path]) =>
  PLACES.map(([where, options]) => [start, where, path, options] as const),
)
test.each(KILLED)(
  "%s that starts %s is killed at any step, and leaves nothing open",
  async (...[, , path, options]) => {
    const { host, kernel, run, isClean } = await world(options)
    for (let step = 0, end = 0; end !== NONE; step++) {
      const dir = `/work/${step}`
      await put(host.files, dir)
      end = await run(dir, path, (pid) => endApp(kernel, pid, Signal.KILL), step)
      // At its last steps it can still end by itself first, or hear that it gets no child.
      expect([Signal.KILL, LOOKED_AT, Errno.AGAIN, NONE]).toContain(end)
      expect(await run(dir, `${dir}/one`, NOTHING, 0)).toBe(LOOKED_AT)
      await clear(host.files, dir)
      isClean()
    }
  },
  HANG_MS,
)

test(
  "at any step a link leads to a program of the system that nobody has started before",
  async () => {
    const ends = new Set<number>()
    const dir = "/work/first"
    for (let step = 0; !ends.has(NONE); step++) {
      const { host, other, run, isClean } = await world()
      await put(host.files, dir)
      ends.add(await run(dir, "l", () => moves("to-system", "l")(other, dir), step))
      isClean()
    }
    expect(ends).toEqual(new Set([SYSTEM, LOOKED_AT, NONE]))
  },
  HANG_MS,
)
/** A folder in which `one` is a copy of the system's program. Its first start was killed before anybody had compiled that. */
async function withKilledCopy(dir: string): Promise<World> {
  const { promise: isAsked, resolve } = Promise.withResolvers<void>()
  let isSlow = true
  const made = await world({
    compile: (id, ...rest) => {
      if (!isSlow || id === NONE) return compileChecked(id, ...rest)
      resolve()
      return new Promise(() => {})
    },
  })
  const { host, kernel, start, ended } = made
  await put(host.files, dir)
  await host.files.put(`${dir}/one`, ending(SYSTEM), RUNNABLE)
  const pid = start("l", { cwd: dir })
  await isAsked
  endApp(kernel, pid, Signal.KILL)
  expect(await ended()).toEqual([pid, signaled(Signal.KILL)])
  isSlow = false
  return made
}
test(
  "a copy of a system program was killed, and at any step of its next start a link leads to another program",
  async () => {
    const ends = new Set<number>()
    const dir = "/work/copy"
    for (let step = 0; !ends.has(NONE); step++) {
      const { other, run, isClean } = await withKilledCopy(dir)
      ends.add(await run(dir, "l", () => moves("to-two", "l")(other, dir), step))
      expect(await run(dir, "/usr/bin/system", NOTHING, 0)).toBe(SYSTEM)
      expect(await run(dir, `${dir}/one`, NOTHING, 0)).toBe(SYSTEM)
      expect(await run(dir, `${dir}/two`, NOTHING, 0)).toBe(OTHER)
      isClean()
    }
    expect(ends).toEqual(new Set([OTHER, SYSTEM, NONE]))
  },
  HANG_MS,
)

// Programs that the page loads when somebody wants them

const SYSTEM_BYTES = ending(SYSTEM)
/** What the page says of a program before it has loaded it. */
const UNKNOWN = { source: new Int32Array(SOURCE_WORDS).fill(1), size: 1 }
interface PageWorld extends World {
  /** What the page does. */
  readonly page: Files
  /** Another folder, in which `one` is a file of the page. It awaits what `known` stands for, or something unknown. */
  folder(known?: Known): Promise<string>
}
interface Known {
  readonly source: Int32Array
  readonly size: number
}
const known = async (bytes: Uint8Array): Promise<Known> => ({
  source: await sourceOf(bytes),
  size: bytes.length,
})
/** Nobody knows more of the program in `one` than that the page has it. After somebody has asked, it is `loaded`. */
async function pageWorld(loaded: Uint8Array): Promise<PageWorld> {
  const made = await world()
  const { host, kernel } = made
  const { files } = host
  const page = new Files(host.kernel.memory, host.kernel.at, PAGE_OWNER + 1)
  let dir = ""
  const contents = async (source: Int32Array): Promise<Uint8Array> => {
    if (!isSameSource(source, UNKNOWN.source))
      return isSameSource(source, await sourceOf(ONE)) ? ONE : TWO
    const { source: right, size } = await known(loaded)
    await page.patient(() => page.imageFile(`${dir}/one`, right, size))
    // Whoever has asked looks again, and asks for the right one.
    return new Uint8Array(0)
  }
  const pending = new Pending(kernel, page, { contents }, (ino, source, bytes) =>
    page.patient(() => page.fillContents(ino, source, bytes)),
  )
  files.questions.tell = (question) => pending.ask(question)
  let count = 0
  const folder = async ({ source, size }: Known = UNKNOWN): Promise<string> => {
    dir = `/work/page-${count++}`
    await put(files, dir)
    await files.patient(() => files.unlink(ROOT_INO, `${dir}/one`))
    expect(await page.patient(() => page.imageFile(`${dir}/one`, source, size))).toBe(0)
    return dir
  }
  return { ...made, page, folder }
}
const rowOf = (files: Files, path: string): number => {
  const stat = newStat()
  expect(files.stat(ROOT_INO, path, true, stat)).toBe(0)
  return stat.row
}

test.each([
  ["a program of its own", ONE, LOOKED_AT, false],
  ["a copy of a program of the system", SYSTEM_BYTES, SYSTEM, true],
])(
  "the page loads %s when it is first started, and only then says how long it is",
  async (_what, bytes, end, isElsewhere) => {
    const { run, page, folder, isClean } = await pageWorld(bytes)
    for (const [, path] of [COMMAND, EXECS, SPAWNS]) {
      const dir = await folder()
      expect(await run(dir, path, NOTHING, 0)).toBe(end)
      // The image has the bytes of its own programs, so the file needs none.
      expect(page.isElsewhere(rowOf(page, `${dir}/one`))).toBe(isElsewhere)
      isClean()
    }
  },
  HANG_MS,
)
test.each([
  ["has started before", true],
  ["nobody has started", false],
])(
  "at any step the page puts another program into the file of one that %s",
  async (_what, isStarted) => {
    const [first, second] = await Promise.all([known(ONE), known(TWO)])
    const { host, run, page, other, folder, isClean } = await pageWorld(ONE)
    const ends = new Set<number>()
    for (let step = 0; !ends.has(NONE); step++) {
      const dir = await folder(first)
      const path = `${dir}/one`
      if (isStarted) expect(await run(dir, path, NOTHING, 0)).toBe(LOOKED_AT)
      else await page.patient(() => page.fillContents(rowOf(page, path), first.source, ONE))
      expect(page.isElsewhere(rowOf(page, path))).toBe(false)
      const replaces = (): number => other.imageFile(path, second.source, second.size)
      ends.add(await run(dir, "l", replaces, step))
      if (!ends.has(NONE)) expect(await run(dir, path, NOTHING, 0)).toBe(OTHER)
      await clear(host.files, dir)
      isClean()
    }
    expect([OTHER, LOOKED_AT, ETXTBSY, Errno.NOEXEC, NONE]).toEqual(
      expect.arrayContaining(Array.from(ends)),
    )
    expect(ends.has(OTHER)).toBe(true)
  },
  HANG_MS,
)
