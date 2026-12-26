/** What the threads of a browser do while a case hangs. A page can't say it itself. */
import { readdir, readFile } from "node:fs/promises"
import { basename, join } from "node:path"
import { writesDump } from "../../../testing/process-exit.ts"
import { stacksOf } from "./stacks.ts"

/** Between two looks, so that a thread that runs is told apart from one that waits. */
const LOOK_MS = 1000
/** Linux counts a thread's time in hundredths of a second. */
const TICK_MS = 10
const SLEEPS = "S"
const KIB_PER_MIB = 1024
/** Here Linux has a folder for each process, with its number as the name. */
const PROCESSES = "/proc"

/** Where these are in `/proc/PID/stat`, behind the name. */
const Field = { STATE: 0, USER_TICKS: 11, SYSTEM_TICKS: 12 } as const

interface Thread {
  readonly name: string
  readonly state: string
  readonly ticks: number
  /** The function of Linux in which it sleeps. */
  readonly place: string
}
type Threads = ReadonlyMap<string, Thread>

/** Without those that end meanwhile. */
async function threadsOf(process: string): Promise<Threads> {
  const folder = join(process, "task")
  const threads = new Map<string, Thread>()
  for (const id of await readdir(folder).catch((): string[] => [])) {
    const thread = await threadAt(`${folder}/${id}`).catch(() => undefined)
    if (thread) threads.set(id, thread)
  }
  return threads
}
async function threadAt(folder: string): Promise<Thread> {
  const stat = await readFile(`${folder}/stat`, "latin1")
  const place = await readFile(`${folder}/wchan`, "latin1").catch(() => "")
  const nameEnd = stat.lastIndexOf(")")
  const fields = stat.slice(nameEnd + 2).split(" ")
  return {
    name: stat.slice(stat.indexOf("(") + 1, nameEnd),
    state: fields[Field.STATE]!,
    ticks: Number(fields[Field.USER_TICKS]) + Number(fields[Field.SYSTEM_TICKS]),
    place,
  }
}

/** The first thread in any case, and of the others those that do something. */
function lineOf(isFirst: boolean, before: Thread, now: Thread): string | undefined {
  const ranMs = (now.ticks - before.ticks) * TICK_MS
  if (!isFirst && ranMs === 0 && now.state === SLEEPS) return undefined
  const where = now.place === "" || now.place === "0" ? "" : ` in ${now.place}`
  return `  ${isFirst ? "first thread" : "thread"} ${now.name}: ${now.state}${where}, ran ${ranMs} of ${LOOK_MS} ms`
}
/** Empty for a process that has ended. */
const statusOf = (process: string): Promise<string> =>
  readFile(join(process, "status"), "latin1").catch(() => "")
/** Whether it has crashed and Linux writes its dump. No thread of it does anything then, and no debugger can look at them. */
export const isCrashed = async (pid: number, processes = PROCESSES): Promise<boolean> =>
  writesDump(await statusOf(join(processes, String(pid))))

/** How much of the process is in memory. */
function memoryIn(status: string): string {
  const mib = (kib: string | undefined): number => Math.round(Number(kib) / KIB_PER_MIB)
  const [, most] = /^VmHWM:\s+(\d+) kB$/m.exec(status) ?? []
  const [, now] = /^VmRSS:\s+(\d+) kB$/m.exec(status) ?? []
  return now ? `${mib(now)} MiB in memory, ${mib(most)} at most` : "it has ended"
}
async function linesOf(process: string): Promise<string[]> {
  const before = await threadsOf(process)
  await Bun.sleep(LOOK_MS)
  const now = await threadsOf(process)
  const status = await statusOf(process)
  const pid = basename(process)
  const title = `process ${pid}: ${memoryIn(status)}`
  if (writesDump(status)) return [`${title}. It crashed and writes its dump`]
  const lines = Array.from(now, ([id, thread]) =>
    lineOf(id === pid, before.get(id) ?? thread, thread),
  ).filter((line) => line !== undefined)
  const others = now.size - lines.length
  return [title].concat(lines, `  ${others} more threads sleep`)
}

/** So a thread sleeps that has nothing to do. Every engine's first one does. */
const IDLE = /poll/
/** Whether the page of this process can answer. */
async function isIdle(process: string): Promise<boolean> {
  const first = (await threadsOf(process)).get(basename(process))
  return first !== undefined && IDLE.test(first.place)
}

/**
 * For a case that hangs: which threads of these processes run and where the others wait. Of the processes that are stuck also
 * the stacks, if there is a debugger. When none is, it is not the page that stands still, and all are shown. One that has crashed
 * says why the case hangs, and its stacks come from its dump.
 */
export async function describeThreads(
  pids: readonly number[],
  processes = PROCESSES,
): Promise<string> {
  const folders = pids.map((pid) => join(processes, String(pid)))
  const lines = await Promise.all(folders.map(linesOf))
  const idle = await Promise.all(folders.map(isIdle))
  const crashed = await Promise.all(pids.map((pid) => isCrashed(pid, processes)))
  const stuck = pids.filter((_, i) => !idle[i] && !crashed[i])
  const asked = stuck.length > 0 || crashed.includes(true) ? stuck : pids
  // Only now, because a process that a debugger has stopped would seem to sleep.
  const stacks = await Promise.all(asked.map((pid) => stacksOf(pid)))
  return lines.flat().concat(stacks).join("\n")
}
