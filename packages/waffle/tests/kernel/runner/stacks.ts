/** Where the threads of a process are in their code, as a debugger says it. */
import { statSync } from "node:fs"
import { mkdtemp, open, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"

/** It first reads the browser's libraries. */
const LIMIT_S = 30
/** Nothing waits for a dump. */
const DUMP_LIMIT_S = 120
/** Whoever doesn't end when asked to is ended after that. */
const GRACE_S = 2
/** The first thread of a browser's process runs its page, or its network. */
const FRAMES_OF_FIRST = 40
/** The first eight or so are only about waiting itself, and the next ones say for what. */
const FRAMES_OF_OTHERS = 16

/** What a debugger is asked for. The process goes on running afterwards. */
const GDB = [
  "-batch",
  "-ex",
  `thread apply 1 bt ${FRAMES_OF_FIRST}`,
  "-ex",
  `thread apply all bt ${FRAMES_OF_OTHERS}`,
]
/** What a dump says beside the stacks: what the program was at when it crashed, and where its files lay. */
const OF_DUMP = ["-o", "register read", "-o", "image list -o -f"]
const LLDB = [
  "--batch",
  "-o",
  `thread backtrace -c ${FRAMES_OF_FIRST} 1`,
  "-o",
  `thread backtrace -c ${FRAMES_OF_OTHERS} all`,
]
/** Ubuntu puts lldb's version behind its name. The WASI SDK has one without, which can't look into a process. */
const DEBUGGERS: Readonly<Record<string, readonly string[]>> = {
  gdb: GDB,
  "lldb-18": LLDB,
  "lldb-17": LLDB,
  "lldb-16": LLDB,
  lldb: LLDB,
}
/** Linux mostly lets only root look into a process that one has not started oneself. In CI everybody may be root. */
const AS_ROOT = process.env.CI ? ["sudo", "-n"] : []
const REFUSED = /attach|permitted/i
/**
 * Ends a debugger that hangs, and so the process goes on that it had stopped. It has the debugger's rights, so it can also end one that
 * is root and doesn't want to, and it does so when whoever asked is gone. Macs don't have it.
 */
const limitTo = (limitS: number): string[] =>
  Bun.which("timeout") ? ["timeout", `--kill-after=${GRACE_S}`, String(limitS)] : []

/** Of both debuggers. In a dump only the first one has a name, and that is the program's. */
const THREAD = /^\W*thread #?(\d+)(?:.*?(?:"([^"]*)"|name = '([^']*)')|, stop reason)/i
const NO_NAME = "without a name"
const FRAME = /^\W*(?:frame )?#\d+:?\s+(?:0x([0-9a-f]+)\s*)?(?:in )?(.*)$/
/** What they say where a library doesn't name its functions, and which library it is. */
const NAMELESS = /^(?:\?\?|___lldb_unnamed).*/
const LIBRARY = / from \S+$|^[^`]*`/

/** A part of the process's memory that comes from a file. */
export interface Mapped {
  readonly from: number
  readonly to: number
  /** With the distance from the start of the file's first part. That stays the same from run to run. */
  readonly nameAt: (address: number) => string
}
/** `maps`: the text of `/proc/PID/maps`. */
export function mappedIn(maps: string): Mapped[] {
  const starts = new Map<string, number>()
  return maps.split("\n").flatMap((line) => {
    const [, from, to, path] = /^([0-9a-f]+)-([0-9a-f]+) .* (\/.*)$/.exec(line) ?? []
    if (!from || !to || !path) return []
    const start = starts.get(path) ?? Number.parseInt(from, 16)
    starts.set(path, start)
    const nameAt = (address: number): string =>
      `${basename(path)}+${(address - start).toString(16)}`
    return { from: Number.parseInt(from, 16), to: Number.parseInt(to, 16), nameAt }
  })
}
const FILE = /^\[\s*\d+\] 0x([0-9a-f]+) (\/.*)$/
/** `said`: lldb's list of the files in a dump. It has no ends, and a file can't reach further than it is long. */
function filesIn(said: string, sizeOf: (path: string) => number): Mapped[] {
  return said.split("\n").flatMap((line) => {
    const [, start, path] = FILE.exec(line) ?? []
    if (!start || !path) return []
    const from = Number.parseInt(start, 16)
    const nameAt = (address: number): string => `${basename(path)}+${(address - from).toString(16)}`
    return { from, to: from + sizeOf(path), nameAt }
  })
}
function frameOf(address: string | undefined, said: string, mapped: readonly Mapped[]): string {
  const at = Number.parseInt(address ?? "", 16)
  const library = mapped.find(({ from, to }) => from <= at && at < to)
  const name = said.replace(LIBRARY, "").replace(NAMELESS, "")
  return `    ${library?.nameAt(at) ?? "compiled code"} ${name}`.trimEnd()
}
interface Stack {
  /** The debugger's own. */
  readonly number: string
  readonly name: string
  readonly frames: string[]
}
function stacksIn(said: string, mapped: readonly Mapped[]): Stack[] {
  const stacks: Stack[] = []
  for (const line of said.split("\n")) {
    const thread = THREAD.exec(line)
    if (thread)
      stacks.push({ number: thread[1]!, name: thread[2] ?? thread[3] ?? NO_NAME, frames: [] })
    const frame = thread ? undefined : FRAME.exec(line)
    if (frame) stacks.at(-1)?.frames.push(frameOf(frame[1], frame[2]!, mapped))
  }
  return stacks
}
const longest = (stacks: readonly Stack[]): Stack =>
  stacks.reduce((most, stack) => (stack.frames.length > most.frames.length ? stack : most))
/** What a debugger has said, with threads that stand in the same place only once. */
export function shorten(said: string, mapped: readonly Mapped[]): string[] {
  // The first thread comes again among all of them, with fewer frames. lldb also shows one frame of each when it begins.
  const byNumber = Map.groupBy(stacksIn(said, mapped), ({ number }) => number)
  const threads = Array.from(byNumber.values(), longest)
  const places = Map.groupBy(threads, ({ frames }) => frames.join("\n"))
  return Array.from(places, ([frames, there]) => {
    const names = Array.from(new Set(there.map(({ name }) => name)))
    return `  ${there.length} at this place: ${names.join(", ")}\n${frames}`
  })
}

const mapOf = (pid: number): Promise<string> =>
  readFile(`/proc/${pid}/maps`, "latin1").catch(() => "")
/**
 * As `shorten`. The map is read only when the debugger has answered: a process that has just begun may get its libraries while the
 * debugger starts, and they would have no names.
 */
export async function placesOf(pid: number, answer: Promise<string>): Promise<string[]> {
  const said = await answer
  return shorten(said, mappedIn(await mapOf(pid)))
}

/** What asks a debugger where the threads of `pid` are, if there is one here. */
export function debuggerFor(pid: number): readonly string[] | undefined {
  const chosen = Object.entries(DEBUGGERS).find(([name]) => Bun.which(name))
  return chosen && [chosen[0], "-p", String(pid)].concat(chosen[1])
}
/** What a command has said when it ends. What it leaves behind may hold its output open for longer, and is not waited for. */
async function saidBy(command: string[], limitS: number): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), "debugger-"))
  const path = join(folder, "said")
  const output = await open(path, "w")
  try {
    const { fd } = output
    const timeout = (limitS + 2 * GRACE_S) * 1000
    const all = { stdin: "ignore", stdout: fd, stderr: fd, timeout, killSignal: "SIGKILL" } as const
    await Bun.spawn(command, all).exited
    return await readFile(path, "utf8")
  } finally {
    await output.close()
    await rm(folder, { recursive: true })
  }
}
/** Never waits for long: whoever asks has something else to say, too. */
export async function stacksOf(
  pid: number,
  command = debuggerFor(pid),
  limitS = LIMIT_S,
): Promise<string> {
  // It would be stopped while it waits for the debugger, and that for good if the debugger hangs.
  if (pid === process.pid) return `no stacks of ${pid}: it is the one that asks`
  if (!command) return `no stacks of ${pid}: there is no debugger here`
  const began = performance.now()
  const said = saidBy(AS_ROOT.concat(limitTo(limitS), command), limitS)
  const stacks = await placesOf(pid, said)
  if (stacks.length > 0) return [`stacks of ${pid}`].concat(stacks).join("\n")
  const why = (await said).split("\n").find((line) => REFUSED.test(line))
  const isLate = performance.now() - began >= limitS * 1000
  return `no stacks of ${pid}: ${why ?? `${command[0]} says nothing${isLate ? ` in ${limitS} s` : ""}`}`
}

/** lldb gives the thread that crashed first, and says there why. */
const WHY = /^\* thread #1, .*stop reason = (.*)$/m
const REGISTER = /^ +r\w\w? = .*$/gm
const FAILED = /^error: .*$/m
/** `said`: what lldb says of a dump. */
export function crashIn(said: string, sizeOf: (path: string) => number): string {
  const why = WHY.exec(said)?.[1] ?? FAILED.exec(said)?.[0] ?? "the debugger says nothing of it"
  const registers = said.match(REGISTER) ?? []
  return [why].concat(registers, shorten(said, filesIn(said, sizeOf))).join("\n")
}
const sizeOfFile = (path: string): number => statSync(path, { throwIfNoEntry: false })?.size ?? 0
/** Where a program has crashed, from the dump that Linux has written of it. */
export async function crashOf(dump: string, limitS = DUMP_LIMIT_S): Promise<string> {
  const lldb = Object.keys(DEBUGGERS).find((name) => name.startsWith("lldb") && Bun.which(name))
  if (!lldb) return "there is no debugger here"
  const command = limitTo(limitS).concat(lldb, "--core", dump, LLDB, OF_DUMP)
  return crashIn(await saidBy(command, limitS), sizeOfFile)
}
