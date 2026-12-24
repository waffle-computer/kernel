/**
 * What the files of `/proc` say, in Rust and in TypeScript, from the same tables at the same moment. The processes, threads and
 * their numbers are random. In a process: `LAB_CORE=rust-checked bun packages/waffle/tests/kernel/core/proc-files.ts [SEEDS]`.
 */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Signal } from "../../../kernel/abi/wire.ts"
import { C } from "../../../kernel/core-ts/late/commands.ts"
import { ENTRIES, Entry, Proc } from "../../../kernel/core-ts/late/proc.ts"
import { COMPUTED } from "../../../kernel/core-ts/files/src/shared/layout.ts"
import {
  COMMAND_BASE,
  COMMAND_WORDS,
  F,
  G,
  HandleField as H,
  MAX_TERMINALS,
  P,
  ProcState,
  T,
  TERMINAL_BASE,
  Task,
  W,
  WORKER_BASE,
} from "../core.ts"
import { clock, copyOf, differences, OTHER, restore, stopClock, tablesOf } from "../world.ts"
import { CheckedCore } from "./checked.ts"
import { coreFile } from "./files.ts"
import { BUFFER, Program } from "./program.ts"
import { checkStores, saveReached, strayStores } from "./store-check.ts"
import { chooseCore } from "./version.ts"

const SEEDS = Number(process.argv[2] ?? 60)
const MOST_BYTES = 5000
const NOBODY = 77_777
const NAME_ROOM = 16
/** Those that say something. */
const OF_MACHINE = [
  Entry.CPUINFO,
  Entry.LOADAVG,
  Entry.MEMINFO,
  Entry.MACHINE_STAT,
  Entry.UPTIME,
  Entry.OSRELEASE,
  Entry.PID_MAX,
] as const
const OF_PROCESS = [Entry.CMDLINE, Entry.COMM, Entry.STAT, Entry.STATM, Entry.STATUS] as const
const OF_THREAD = [Entry.TASK_COMM, Entry.TASK_STAT, Entry.TASK_STATUS] as const

class Dice {
  constructor(private state: number) {}
  below(n: number): number {
    this.state = (Math.imul(this.state, 0x6c078965) + 0x3039) | 0
    const mixed = Math.imul(this.state ^ (this.state >>> 16), 0x45d9f3b)
    return ((mixed ^ (mixed >>> 15)) >>> 0) % n
  }
  of<T>(list: readonly T[]): T {
    return list[this.below(list.length)]!
  }
  rarely(n: number): boolean {
    return this.below(n) === 0
  }
  /** Of any size, so that there are numbers with few digits too. */
  number(): number {
    return this.below(2 ** (1 + this.below(30)))
  }
  bytes(most: number): Uint8Array {
    const odd = [0, 0x0a, 0x5c, 0x28, 0x80, 0xff]
    return Uint8Array.from({ length: this.below(most + 1) }, () =>
      this.rarely(6) ? this.of(odd) : 0x20 + this.below(90),
    )
  }
}
const asText = (bytes: Uint8Array): string => String.fromCharCode(...bytes)

const wrong: string[] = []
let [reads, writes] = [0, 0]

class Scene {
  readonly h = new Hand(false)
  readonly program: Program
  private readonly fd: number
  private readonly handle: number
  constructor(private readonly dice: Dice) {
    const { h } = this
    h.addProc()
    h.world.kernel.beFirst(0)
    this.program = new Program(h)
    this.fd = h.open("/proc/self/comm", { write: true })
    this.handle = h.row(this.fd, F.Target)
    this.people()
    this.numbers()
  }
  private get handleAt(): number {
    const { at } = this.h.world
    return at.base + at.handle + this.handle * H.WORDS
  }
  private equal(what: string, got: unknown, want: unknown): void {
    if (got !== want) wrong.push(`${what}: ${JSON.stringify(got)} instead of ${JSON.stringify(want)}`)
  }
  /** Children, threads, and some that have stopped or ended. */
  private people(): void {
    const { dice, h } = this
    const { kernel, tasks } = h.world
    const parents = tasks.slice()
    for (let count = dice.below(8); count > 0; count--) {
      const slot = kernel.fork(dice.of(parents).slot)
      const child = new Task(slot, kernel.proc(slot, P.Pid))
      kernel.setProc(slot, P.Worker, OTHER)
      parents.push(child)
    }
    for (const { slot } of parents)
      for (let count = dice.below(3); count > 0; count--) kernel.spawnThread(slot, 0, 0)
    for (const { pid } of parents.slice(tasks.length))
      if (dice.rarely(4)) kernel.kill(pid, Signal.STOP)
    for (const { slot } of parents.slice(tasks.length)) if (dice.rarely(4)) kernel.end(slot, 0)
  }
  /** What is only told, and not looked at by anybody else here. */
  private numbers(): void {
    const { dice } = this
    const { kernel, words } = this.h.world
    for (const row of this.rows()) {
      for (const field of [P.Cpu, P.CpuPast, P.CpuChildren, P.Pages, P.Group, P.Session])
        kernel.setProc(row, field, dice.number())
      for (const field of [P.Uid, P.Gid])
        kernel.setProc(row, field, dice.rarely(5) ? -dice.number() : dice.number())
      kernel.setProc(row, P.Active, dice.below(2))
      kernel.setProc(row, P.Terminal, dice.below(3) * (1 + dice.below(MAX_TERMINALS)))
      if (kernel.proc(row, P.Terminal) > MAX_TERMINALS) kernel.setProc(row, P.Terminal, -NOBODY)
      this.command(row)
    }
    for (let index = 0; index < MAX_TERMINALS; index++)
      words[TERMINAL_BASE + index * T.WORDS + T.Foreground] = dice.number()
    for (let worker = 0; worker < 20; worker++)
      words[WORKER_BASE + worker * W.WORDS + W.Ran] = dice.rarely(2) ? dice.number() >> 4 : 0
    words[G.Idle] = dice.rarely(3) ? dice.number() : 0
  }
  private command(row: number): void {
    const { dice } = this
    const { commands } = this.h.world.kernel
    const { words } = this.h.world
    if (dice.rarely(2)) {
      const args = dice.bytes(dice.rarely(8) ? MOST_BYTES : 40)
      commands.runs(row, asText(dice.bytes(30)), args, asText(dice.bytes(20)))
    } else commands.rename(row, asText(dice.bytes(20)))
    const at = COMMAND_BASE + row * COMMAND_WORDS
    const started = clock.now + dice.number() - dice.number() / 3
    new Float64Array(words.buffer, words.byteOffset)[(at + C.Started) >> 1] = started
    // Somebody was ended while it changed this.
    if (dice.rarely(9)) words[at + C.Seq]! |= 1
  }
  private rows(): number[] {
    const { kernel, at } = this.h.world
    return Array.from({ length: at.processes }, (_, row) => row).filter(
      (row) => kernel.proc(row, P.State) !== ProcState.Free,
    )
  }
  /** Puts the open file somewhere else. */
  private goTo(node: number, position: number): void {
    const { words } = this.h.world
    words[this.handleAt + H.INODE] = node
    new Float64Array(words.buffer, words.byteOffset)[(this.handleAt + H.POSITION) >> 1] = position
  }
  private get position(): number {
    const { words } = this.h.world
    return new Float64Array(words.buffer, words.byteOffset)[(this.handleAt + H.POSITION) >> 1]!
  }
  private get missed(): number {
    const { core } = this.h.world.kernel
    return core instanceof CheckedCore ? core.tally.calls.fd_read!.missed + core.tally.calls.fd_write!.missed : 0
  }
  read(pid: number, entry: number, position: number, bytes: number): void {
    const { program, h } = this
    const { kernel, files, words } = h.world
    const what = `${Entry[entry]} of ${pid}, ${bytes} bytes from ${position}`
    const node = COMPUTED + pid * ENTRIES + entry
    const idle = words[G.Idle]!
    this.goTo(node, position)
    h.world.calls.actFor(h.task.slot)
    const into = new Uint8Array(bytes)
    const count = new Proc(kernel, files).read(this.handle, into)
    const [wantedPosition, wantedIdle] = [this.position, words[G.Idle]!]

    words[G.Idle] = idle
    this.goTo(node, position)
    const { missed } = this
    program.list([BUFFER, bytes])
    const errno = program.read(this.fd)
    this.equal(`${what}: calls that went on`, this.missed - missed, 0)
    this.equal(`${what}: errno`, errno, count < 0 ? -count : 0)
    if (count >= 0) this.equal(`${what}: count`, program.moved, count)
    const got = program.bytes.slice(BUFFER, BUFFER + Math.max(0, count))
    this.equal(what, asText(got), asText(into.subarray(0, Math.max(0, count))))
    this.equal(`${what}: position`, this.position, wantedPosition)
    this.equal(`${what}: idle time`, words[G.Idle], wantedIdle)
    reads++
  }
  /** The name of a process, with these bytes. */
  write(pid: number, entry: number, bytes: Uint8Array): void {
    const { program, h } = this
    const { kernel, files } = h.world
    const what = `${JSON.stringify(asText(bytes))} as the name of ${pid}`
    this.goTo(COMPUTED + pid * ENTRIES + entry, 0)
    const live = tablesOf(h.world)
    const before = copyOf(live)
    const count = new Proc(kernel, files).write(h.task.slot, this.handle, bytes)
    const done = copyOf(live)
    restore(live, before)
    const { missed } = this
    program.bytes.set(bytes, BUFFER)
    program.list([BUFFER, bytes.length])
    const errno = program.write(this.fd)
    // Rust doesn't take a write of nothing.
    this.equal(`${what}: calls that went on`, this.missed - missed, bytes.length === 0 ? 1 : 0)
    this.equal(`${what}: errno`, errno, count < 0 ? -count : 0)
    if (count >= 0) this.equal(`${what}: count`, program.moved, count)
    for (const text of differences(live, done)) wrong.push(`${what}: ${text}`)
    writes++
  }
  play(): void {
    const { dice } = this
    const { kernel } = this.h.world
    const pids = this.rows().map((row) => kernel.proc(row, P.Pid))
    const some = (): [number, number] => [
      dice.rarely(2) ? 0 : dice.number() % 700,
      dice.rarely(2) ? MOST_BYTES : 1 + dice.below(200),
    ]
    for (const entry of OF_MACHINE) this.read(0, entry, ...some())
    for (const pid of pids.concat(NOBODY))
      for (const entry of [...OF_PROCESS, ...OF_THREAD]) this.read(pid, entry, ...some())
    for (const pid of [...pids, this.h.task.pid, this.h.task.pid, NOBODY])
      this.write(pid, dice.of([Entry.COMM, Entry.TASK_COMM]), dice.bytes(NAME_ROOM + 4))
  }
}

stopClock()
await chooseCore(process.env.LAB_CORE, coreFile)
await checkStores(process.env.LAB_CORE)
const begun = performance.now()
const realNow = performance.now.bind(performance)
for (let seed = 1; seed <= SEEDS; seed++) {
  const dice = new Dice(seed)
  const up = dice.rarely(10) ? -5 : dice.number() + dice.below(1000) / 7
  performance.now = () => clock.now + up - performance.timeOrigin
  const before = wrong.length
  new Scene(dice).play()
  if (wrong.length > before) wrong.push(`(seed ${seed})`)
}
performance.now = realNow
await saveReached()
const bad = wrong.concat(Array.from(strayStores))
const took = Math.round(performance.now() - begun)
console.log(
  bad.length === 0
    ? `ok: ${reads} reads and ${writes} names, ${took} ms`
    : `WRONG\n${bad.slice(0, 40).join("\n")}`,
)
process.exit(bad.length === 0 ? 0 : 1)
