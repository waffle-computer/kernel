/** Where the threads of a process are in their code, as a debugger says it. */
import { readFile } from "node:fs/promises"
import { basename } from "node:path"

/** It first reads the browser's libraries. */
const LIMIT_MS = 30_000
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

/** Of both debuggers. */
const THREAD = /^\W*thread #?(\d+).*?(?:"([^"]*)"|name = '([^']*)')/i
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
    if (thread) stacks.push({ number: thread[1]!, name: thread[2] ?? thread[3]!, frames: [] })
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

/** Never throws: whoever asks has something else to say, too. */
export async function stacksOf(pid: number): Promise<string> {
  const chosen = Object.entries(DEBUGGERS).find(([name]) => Bun.which(name))
  if (!chosen) return `no stacks of ${pid}: there is no debugger here`
  const command = AS_ROOT.concat(chosen[0], "-p", String(pid), chosen[1])
  const child = Bun.spawn(command, { stdin: "ignore", stderr: "pipe", timeout: LIMIT_MS })
  const said = new Response(child.stdout).text()
  const wrong = new Response(child.stderr).text()
  const stacks = await placesOf(pid, said)
  if (stacks.length > 0) return [`stacks of ${pid}`].concat(stacks).join("\n")
  const lines = ((await said) + (await wrong)).split("\n")
  const why = lines.find((line) => REFUSED.test(line))
  return `no stacks of ${pid}: ${why ?? `${chosen[0]} says nothing`}`
}
