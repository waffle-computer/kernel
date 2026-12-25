/** What the threads of a browser do while one of its pages gives no answer. Such a page can't say it itself. */
import { readdir, readFile } from "node:fs/promises"
import { stacksOf } from "./stacks.ts"

/** Between two looks, so that a thread that runs is told apart from one that waits. */
const LOOK_MS = 1000
/** Linux counts a thread's time in hundredths of a second. */
const TICK_MS = 10
const SLEEPS = "S"
const KIB_PER_MIB = 1024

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
async function threadsOf(pid: number): Promise<Threads> {
  const folder = `/proc/${pid}/task`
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
function lineOf(pid: number, id: string, before: Thread, now: Thread): string | undefined {
  const ranMs = (now.ticks - before.ticks) * TICK_MS
  const isFirst = id === String(pid)
  if (!isFirst && ranMs === 0 && now.state === SLEEPS) return undefined
  const where = now.place === "" || now.place === "0" ? "" : ` in ${now.place}`
  return `  ${isFirst ? "first thread" : "thread"} ${now.name}: ${now.state}${where}, ran ${ranMs} of ${LOOK_MS} ms`
}
/** How much of the process is in memory. */
async function memoryOf(pid: number): Promise<string> {
  const status = await readFile(`/proc/${pid}/status`, "latin1").catch(() => "")
  const mib = (kib: string | undefined): number => Math.round(Number(kib) / KIB_PER_MIB)
  const [, most] = /^VmHWM:\s+(\d+) kB$/m.exec(status) ?? []
  const [, now] = /^VmRSS:\s+(\d+) kB$/m.exec(status) ?? []
  return now ? `${mib(now)} MiB in memory, ${mib(most)} at most` : "it has ended"
}
async function linesOf(pid: number): Promise<string[]> {
  const before = await threadsOf(pid)
  await Bun.sleep(LOOK_MS)
  const now = await threadsOf(pid)
  const lines = Array.from(now, ([id, thread]) =>
    lineOf(pid, id, before.get(id) ?? thread, thread),
  ).filter((line) => line !== undefined)
  const others = now.size - lines.length
  return [`process ${pid}: ${await memoryOf(pid)}`].concat(lines, `  ${others} more threads sleep`)
}

/** So a thread sleeps that has nothing to do. Every engine's first one does. */
const IDLE = /poll/
/** Whether the page of this process can answer. */
async function isIdle(pid: number): Promise<boolean> {
  const first = (await threadsOf(pid)).get(String(pid))
  return first !== undefined && IDLE.test(first.place)
}

/**
 * For a page that doesn't answer: which threads of these processes run and where the others wait. Of the processes that are stuck also
 * the stacks, if there is a debugger. When none is, it is not the page that stands still, and all are shown.
 */
export async function describeThreads(pids: readonly number[]): Promise<string> {
  const lines = await Promise.all(pids.map(linesOf))
  const idle = await Promise.all(pids.map(isIdle))
  const stuck = pids.filter((_, i) => !idle[i])
  // Only now, because a process that a debugger has stopped would seem to sleep.
  const stacks = await Promise.all((stuck.length > 0 ? stuck : pids).map((pid) => stacksOf(pid)))
  return lines.flat().concat(stacks).join("\n")
}
