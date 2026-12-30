/** What the files of `/proc` say, byte by byte as Linux's `fs/proc` prints them. Main has the same formats in `vfs/procfs-files.ts`. */
import { KERNEL_RELEASE } from "../../abi/wire.ts"
import { parentPid } from "../combined/kernel/first.ts"
import { ChildNews, G, LAST_PID, MAX_WORKERS, P, T } from "../../tables/layout.ts"
import { type Entry as Entries, Entry } from "../../tables/commands.ts"
import type { Proc } from "./proc.ts"
import { processors } from "../../abi/processors.ts"

const WASM_PAGE = 65536
const NO_TERMINAL = -1
const TERMINAL_DEVICE = 0x8800
const SIGCHLD = 17
const NICE_NORMAL = 20
const NO_LIMIT = "18446744073709551615"
const TICKS_PER_SECOND = 100
const UNITS_PER_TICK = 1000
const STATES = { R: "running", S: "sleeping", T: "stopped", Z: "zombie" } as const
/** Columns of a CPU line after user, nice, system and idle. */
const REST_OF_CPU = " 0 0 0 0 0 0"
const SOFTIRQ_KINDS = 10
/** How many numbers of `stat` come after the resident pages, and mean nothing here. */
const AFTER_LIMIT = 9
const AFTER_PROCESSOR = 13
const zeros = (count: number): string => Array(count).fill("0").join(" ")

const ticks = (ms: number): number => Math.floor((ms / 1000) * TICKS_PER_SECOND)
/** What the tables have, in units of 0.01 ms, as ticks. */
const ticksOf = (units: number): number => Math.floor(units / UNITS_PER_TICK)
const secondsOf = (count: number): string => (count / TICKS_PER_SECOND).toFixed(2)

/**
 * Of several threads each shows whether it runs. A Worker in which programs can't suspend doesn't keep that, so of
 * processes with one thread only the one that looks is said to run.
 */
function stateOf(proc: Proc, row: number): keyof typeof STATES {
  const { kernel } = proc
  const slot = kernel.proc(row, P.Home)
  if (proc.isZombie(slot)) return "Z"
  if (kernel.proc(slot, P.Stopped) !== 0 && kernel.proc(slot, P.News) !== ChildNews.STOPPING) return "T"
  const runs = kernel.proc(slot, P.Threads) > 0 ? kernel.proc(row, P.Active) !== 0 : slot === proc.running
  return runs ? "R" : "S"
}
const threadsOf = (proc: Proc, slot: number): number => proc.kernel.proc(slot, P.Threads) + 1
const parentOf = (proc: Proc, slot: number): number => parentPid(proc.kernel, slot)
/** `row` is that of a thread. */
function status(proc: Proc, row: number): string {
  const { kernel } = proc
  const slot = kernel.proc(row, P.Home)
  const state = stateOf(proc, row)
  const [pid, uid, gid, group] = [P.Pid, P.Uid, P.Gid, P.Group].map((field) => kernel.proc(slot, field)) as [number, number, number, number]
  const name = kernel.commands.of(slot).name.replaceAll("\\", "\\\\").replaceAll("\n", "\\n")
  const all = (id: number): string => Array(4).fill(id).join("\t")
  return `Name:\t${name}\nState:\t${state} (${STATES[state]})\nTgid:\t${pid}\nPid:\t${kernel.proc(row, P.Pid)}\nPPid:\t${parentOf(proc, slot)}\nUid:\t${all(uid)}\nGid:\t${all(gid)}\nNSpgid:\t${group}\nNSsid:\t${kernel.proc(slot, P.Session)}\nThreads:\t${threadsOf(proc, slot)}\n`
}
/** 52 numbers. Where nothing is known Linux prints 0 too. `isWhole` is about all threads, and otherwise it is about one. */
function stat(proc: Proc, row: number, isWhole: boolean): string {
  const { kernel } = proc
  const slot = kernel.proc(row, P.Home)
  const { name, started } = kernel.commands.of(slot)
  const state = stateOf(proc, row)
  const group = kernel.proc(slot, P.Group)
  const terminal = kernel.proc(slot, P.Terminal) - 1
  const pages = proc.pagesOf(slot)
  const [device, foreground] = terminal < 0 ? [0, NO_TERMINAL] : [TERMINAL_DEVICE + terminal, kernel.terminalWord(terminal, T.Foreground)]
  const who = `${parentOf(proc, slot)} ${group} ${kernel.proc(slot, P.Session)} ${device} ${foreground} ${zeros(5)}`
  // Nothing here tells the time in the kernel from that in the program.
  const when = `${ticksOf(kernel.timeOf(row, isWhole))} 0 ${ticksOf(kernel.childrenTime(slot))} 0 ${NICE_NORMAL} 0 ${threadsOf(proc, slot)} 0 ${ticks(Math.max(0, started - kernel.began))}`
  const memory = `${pages * WASM_PAGE} ${pages} ${NO_LIMIT}`
  return `${kernel.proc(row, P.Pid)} (${name}) ${state} ${who} ${when} ${memory} ${zeros(AFTER_LIMIT)} ${state === "R" ? 0 : 1} 0 0 ${SIGCHLD} 0 ${zeros(AFTER_PROCESSOR)}\n`
}
/** Milliseconds for which programs ran on each processor. Every Worker is one, and when there are more of them, some share. */
function ranOnEach({ kernel }: Proc): number[] {
  const ran = new Array<number>(processors()).fill(0)
  for (let worker = 0; worker < MAX_WORKERS; worker++) ran[worker % ran.length]! += kernel.ranIn(worker)
  return ran
}
const sumOf = (numbers: readonly number[]): number => numbers.reduce((sum, number) => sum + number, 0)
function machineStat(proc: Proc): string {
  const up = ticks(proc.upMs)
  const ran = ranOnEach(proc)
  const line = (name: string, busy: number, idle: number): string => `${name} ${busy} 0 0 ${idle}${REST_OF_CPU}\n`
  const cpus = ran.map((ms, processor) => line(`cpu${processor}`, ticks(ms), Math.max(0, up - ticks(ms)))).join("")
  return `${line("cpu ", ticks(sumOf(ran)), idleOf(proc))}${cpus}intr 0\nctxt 0\nbtime ${Math.floor(proc.booted / 1000)}\nprocesses ${lastPid(proc)}\nprocs_running 1\nprocs_blocked 0\nsoftirq ${zeros(SOFTIRQ_KINDS + 1)}\n`
}
/** Of all processors together, in ticks. */
function idleOf(proc: Proc): number {
  const ran = ranOnEach(proc)
  return proc.kernel.idleTime(Math.max(0, ticks(proc.upMs * ran.length - sumOf(ran))))
}
/** The number that was given last, also when its process is gone. They are given one after the other, so it also says how many there were. */
const lastPid = ({ kernel }: Proc): number => Math.max(0, Atomics.load(kernel.words, G.NextPid) - 1)

function memory(proc: Proc): string {
  const total = proc.memoryBytes
  const line = (label: string, bytes: number): string => `${`${label}:`.padEnd(16)}${String(Math.floor(bytes / 1024)).padStart(8)} kB\n`
  return ["MemTotal", "MemFree", "MemAvailable"].map((label) => line(label, total)).join("") + ["Buffers", "Cached", "SwapCached", "SwapTotal", "SwapFree"].map((label) => line(label, 0)).join("")
}

/** `row` is the process or thread it is about, if it is about one. */
export function text(proc: Proc, entry: Entries, row: number): string {
  const slot = row < 0 ? row : proc.kernel.proc(row, P.Home)
  switch (entry) {
    case Entry.CMDLINE:
      return proc.kernel.commands.of(slot).args
    case Entry.COMM:
    case Entry.TASK_COMM:
      return `${proc.kernel.commands.of(slot).name}\n`
    case Entry.STAT:
    case Entry.TASK_STAT:
      return stat(proc, row, entry === Entry.STAT)
    case Entry.STATM:
      return `${proc.pagesOf(slot)} ${proc.pagesOf(slot)} ${zeros(5)}\n`
    case Entry.STATUS:
    case Entry.TASK_STATUS:
      return status(proc, row)
    case Entry.CPUINFO:
      return Array.from({ length: processors() }, (_, cpu) => `processor\t: ${cpu}\n\n`).join("")
    case Entry.LOADAVG:
      return `0.00 0.00 0.00 1/${proc.slots().length} ${lastPid(proc)}\n`
    case Entry.MEMINFO:
      return memory(proc)
    case Entry.MACHINE_STAT:
      return machineStat(proc)
    case Entry.UPTIME:
      return `${secondsOf(ticks(proc.upMs))} ${secondsOf(idleOf(proc))}\n`
    case Entry.OSRELEASE:
      return `${KERNEL_RELEASE}\n`
    case Entry.PID_MAX:
      return `${LAST_PID + 1}\n`
    default:
      return ""
  }
}
