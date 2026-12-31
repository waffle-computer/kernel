/** The Linux fields for the rows made by proc-scene. Check even the bytes outside a short read. */
import { KERNEL_RELEASE, Signal } from "../../../kernel/abi/wire.ts"
import {
  ChildNews,
  LAST_PID,
  asleepAt,
  COMMAND_BASE,
  COMMAND_WORDS,
  G,
  MAX_WORKERS,
  P,
  ProcState,
  T,
  W,
  WORD_BYTES,
  WORKER_BASE,
} from "../../../kernel/tables/layout.ts"
import { C, NAME_BYTES, Entry } from "../../../kernel/tables/commands.ts"
import { beganIn } from "../../../kernel/tables/memory.ts"
import type { Tables } from "../../../kernel/tables/readers.ts"
import { TERMINAL_BASE } from "../core.ts"
import { processors } from "../../../kernel/abi/processors.ts"
import { asText } from "./proc-scene.ts"

const MS_PER_SECOND = 1000
const UNITS_PER_TICK = 1000
const TICKS_PER_SECOND = 100
// Converting to seconds first loses a tick at boundaries such as 2030 ms.
const ticksOf = (ms: number): number => Math.floor((ms * TICKS_PER_SECOND) / MS_PER_SECOND)
const WASM_PAGE = 65536
const FIRST_PTY = 0x8800
const NO_GROUP = -1
const NORMAL_PRIORITY = 20
const State = { STOPPED: "T", ZOMBIE: "Z", ASLEEP: "S", RUNNING: "R" } as const
const STATES = {
  [State.STOPPED]: "stopped",
  [State.ZOMBIE]: "zombie",
  [State.ASLEEP]: "sleeping",
  [State.RUNNING]: "running",
} as const

function state(kernel: Tables, home: number, row: number): keyof typeof STATES {
  if (kernel.proc(home, P.State) === ProcState.Zombie) return State.ZOMBIE
  if (kernel.proc(home, P.Stopped) && kernel.proc(home, P.News) !== ChildNews.STOPPING)
    return State.STOPPED
  return kernel.proc(row, P.Asleep) === asleepAt(kernel.proc(row, P.Wake))
    ? State.ASLEEP
    : State.RUNNING
}

/** These fixtures have no CPU counter wrap and keep the original parent or init. */
export function processText(
  kernel: Tables,
  rows: readonly number[],
  row: number,
  entry: Entry,
): string {
  const home = kernel.proc(row, P.Home)
  const of = (field: P): number => kernel.proc(home, field)
  const pid = kernel.proc(row, P.Pid)
  const command = COMMAND_BASE + row * COMMAND_WORDS
  const { bytes, words } = kernel
  const from = (command + C.Name) * WORD_BYTES
  const name = asText(bytes.subarray(from, from + NAME_BYTES)).split("\0")[0]!
  const letter = state(kernel, home, row)
  if (entry === Entry.COMM || entry === Entry.TASK_COMM) return name + "\n"
  if (entry === Entry.CMDLINE) {
    const start = (command + C.Text) * WORD_BYTES + words[command + C.PathBytes]!
    return letter === State.ZOMBIE
      ? ""
      : asText(bytes.subarray(start, start + words[command + C.ArgumentBytes]!))
  }
  const pages = letter === State.ZOMBIE ? 0 : of(P.Pages)
  if (entry === Entry.STATM) return `${pages} ${pages} 0 0 0 0 0\n`
  const parent = of(P.Parent)
  const parentPid = parent < 0 ? 1 : kernel.proc(parent, P.Pid)
  const ppid = words[G.First] === home + 1 ? 0 : parentPid
  const threads = rows.filter((slot) => kernel.proc(slot, P.Home) === home)
  if (entry === Entry.STATUS || entry === Entry.TASK_STATUS) {
    const ids = (field: P): string => Array(4).fill(of(field)).join("\t")
    return [
      "Name:\t" + name.replaceAll("\\", "\\\\").replaceAll("\n", "\\n"),
      `State:\t${letter} (${STATES[letter]})`,
      `Tgid:\t${of(P.Pid)}`,
      `Pid:\t${pid}`,
      `PPid:\t${ppid}`,
      `Uid:\t${ids(P.Uid)}`,
      `Gid:\t${ids(P.Gid)}`,
      `NSpgid:\t${of(P.Group)}`,
      `NSsid:\t${of(P.Session)}`,
      `Threads:\t${threads.length}`,
      "",
    ].join("\n")
  }
  if (entry !== Entry.STAT && entry !== Entry.TASK_STAT) throw new Error(Entry[entry])
  const terminal = of(P.Terminal) - 1
  const foreground =
    terminal < 0 ? NO_GROUP : words[TERMINAL_BASE + terminal * T.WORDS + T.Foreground]!
  const cpu =
    entry === Entry.STAT
      ? threads.reduce((sum, slot) => sum + kernel.proc(slot, P.Cpu), of(P.CpuPast))
      : kernel.proc(row, P.Cpu)
  const started = new DataView(bytes.buffer, bytes.byteOffset).getFloat64(
    (command + C.Started) * WORD_BYTES,
    true,
  )
  // The 52 fields of /proc/pid/stat. The name may itself contain spaces or ')'.
  return (
    [
      pid,
      `(${name})`,
      letter,
      ppid,
      of(P.Group),
      of(P.Session),
      terminal < 0 ? 0 : FIRST_PTY + terminal,
      foreground,
      0,
      0,
      0,
      0,
      0,
      Math.floor(cpu / UNITS_PER_TICK),
      0,
      Math.floor(of(P.CpuChildren) / UNITS_PER_TICK),
      0,
      NORMAL_PRIORITY,
      0,
      threads.length,
      0,
      ticksOf(Math.max(0, started - beganIn(kernel.memory)[0]!)),
      pages * WASM_PAGE,
      pages,
      "18446744073709551615",
      "0 0 0 0 0 0 0 0 0",
      Number(letter !== State.RUNNING),
      0,
      0,
      Signal.CHLD,
      0,
      "0 0 0 0 0 0 0 0 0 0 0 0 0",
    ].join(" ") + "\n"
  )
}

/** The wall clock can jump after the mount. Only btime uses it. */
export function machineAnswer(
  kernel: Tables,
  rows: readonly number[],
  entry: Entry,
  up: number,
  boot: number,
): { text: string; idle: number } {
  const { words } = kernel
  const last = words[G.NextPid]! - 1
  const cpus = Array.from({ length: processors() }, (_, i) => i)
  const prior = words[G.Idle]!
  if (entry === Entry.CPUINFO)
    return { text: cpus.map((cpu) => `processor\t: ${cpu}\n\n`).join(""), idle: prior }
  if (entry === Entry.PID_MAX) return { text: `${LAST_PID + 1}\n`, idle: prior }
  if (entry === Entry.OSRELEASE) return { text: KERNEL_RELEASE + "\n", idle: prior }
  if (entry === Entry.LOADAVG) {
    const count = rows.filter((row) => kernel.proc(row, P.Home) === row).length
    return { text: `0.00 0.00 0.00 1/${count} ${last}\n`, idle: prior }
  }
  if (entry === Entry.MEMINFO) {
    const keys = [
      "MemTotal",
      "MemFree",
      "MemAvailable",
      "Buffers",
      "Cached",
      "SwapCached",
      "SwapTotal",
      "SwapFree",
    ]
    // All that a memory of 32 bits can have, as `sysinfo` says too.
    const kb = 4 * 1024 * 1024
    const text = keys
      .map(
        (key) =>
          (key + ":").padEnd(16) + String(key.startsWith("Mem") ? kb : 0).padStart(8) + " kB\n",
      )
      .join("")
    return { text, idle: prior }
  }
  const ran = cpus.map(() => 0)
  for (let i = 0; i < MAX_WORKERS; i++)
    ran[i % cpus.length]! += words[WORKER_BASE + i * W.WORDS + W.Ran]!
  const total = ran.reduce((sum, time) => sum + time, 0)
  const ticks = ticksOf(up)
  const idle = Math.max(prior >>> 0, ticksOf(up * cpus.length - total))
  if (entry === Entry.UPTIME)
    return {
      text: [ticks, idle].map((n) => (n / TICKS_PER_SECOND).toFixed(2)).join(" ") + "\n",
      idle,
    }
  if (entry !== Entry.MACHINE_STAT) throw new Error(Entry[entry])
  const busy = ran.map(ticksOf)
  const text = [
    `cpu  ${ticksOf(total)} 0 0 ${idle} 0 0 0 0 0 0`,
    ...busy.map((n, i) => `cpu${i} ${n} 0 0 ${Math.max(0, ticks - n)} 0 0 0 0 0 0`),
    "intr 0",
    "ctxt 0",
    `btime ${Math.floor(boot / MS_PER_SECOND)}`,
    `processes ${last}`,
    "procs_running 1",
    "procs_blocked 0",
    "softirq 0 0 0 0 0 0 0 0 0 0 0",
    "",
  ].join("\n")
  return { text, idle }
}
