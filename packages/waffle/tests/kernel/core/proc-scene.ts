/** Many processes, threads and numbers for the tests of `/proc`, all by chance. */
import { makeTask, type Task } from "../../../kernel/worker/task/task.ts"
import { comparisonKernel, completed } from "../host-reply.ts"
import { setProcessWord } from "../processes.ts"
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Signal } from "../../../kernel/abi/wire.ts"
import type { Scheduler } from "../../../kernel/core/host/scheduler.ts"
import { C, NAME_BYTES, type Runs } from "../../../kernel/tables/commands.ts"
import {
  Access,
  asleepAt,
  COMMAND_BASE,
  COMMAND_WORDS,
  G,
  MAX_TERMINALS,
  P,
  ProcState,
  T,
  W,
  WORD_BYTES,
  WORKER_BASE,
} from "../../../kernel/tables/layout.ts"
import { TERMINAL_BASE } from "../core.ts"
import { AT_CWD, clock, OTHER, type World } from "../world.ts"
import type { Dice } from "./dice.ts"

/** More than any file of `/proc` says here. */
export const MOST_BYTES = 5000
/** What a path and its arguments have in the table together. */
export const TEXT_BYTES = (COMMAND_WORDS - C.Text) * WORD_BYTES
/** No process has this number. */
export const NOBODY = 77_777

export const asText = (bytes: Uint8Array): string => String.fromCharCode(...bytes)
export const asBytes = (text: string): Uint8Array =>
  Uint8Array.from(text, (letter) => letter.charCodeAt(0))

/** What Linux keeps of a name: 15 bytes at most, up to the first zero. */
const kept = (name: string): string => name.slice(0, NAME_BYTES).split("\0", 1)[0]!
function expectText(what: string, got: string, wanted: string): void {
  if (got !== wanted)
    throw new Error(`${what} is ${JSON.stringify(got)} and not ${JSON.stringify(wanted)}`)
}

/**
 * The process of `slot` begins this program, and its row says so. `leadsTo` is the file at the end of the path, or the path itself when
 * it leads nowhere.
 */
export function begins(world: World, slot: number, runs: Runs, leadsTo = runs.path): void {
  const { kernel, programs } = world
  programs.runs(slot, runs)
  const row = kernel.commands.of(slot)
  expectText("the program", row.path, leadsTo)
  expectText("the name", row.name, kept(runs.name.slice(runs.name.lastIndexOf("/") + 1)))
  expectText("the arguments", row.args, asText(runs.args).slice(0, TEXT_BYTES - leadsTo.length))
}
/** A program gives one of its threads another name, and goes on with the same file and arguments. */
export function rename({ by, kernel }: World, task: Task, name: string, row = task.slot): void {
  const before = kernel.commands.of(row)
  const path = `/proc/self/task/${kernel.proc(row, P.Pid)}/comm`
  const fd = by.open(task, AT_CWD, path, true, 0, Access.Write, 0, 0)
  if (fd < 0) throw new Error(`open ${path}: ${fd}`)
  const count = by.write(task, fd, asBytes(name))
  const closed = by.close(task, fd)
  if (count !== name.length || closed !== 0)
    throw new Error(`${path} took ${count} of ${name.length} bytes, and close said ${closed}`)
  const now = kernel.commands.of(row)
  expectText("the name", now.name, kept(name))
  expectText("the program", now.path, before.path)
  expectText("the arguments", now.args, before.args)
}

/** The Worker of a thread says that it sleeps until its wake word is another than `seen`. */
export function fallsAsleep(kernel: Scheduler, slot: number, seen: number): void {
  const { core } = kernel
  if (core) completed(core.fallsAsleep(slot, seen), "let the thread sleep")
  else comparisonKernel(kernel).fallsAsleep(slot, seen)
  if (kernel.proc(slot, P.Asleep) !== asleepAt(seen)) throw new Error(`thread ${slot} is awake`)
}
export function wakesUp(kernel: Scheduler, slot: number): void {
  const { core } = kernel
  if (core) completed(core.wakesUp(slot), "let the thread go on")
  else comparisonKernel(kernel).wakesUp(slot)
  if (kernel.proc(slot, P.Asleep) !== 0) throw new Error(`thread ${slot} still sleeps`)
}

/** A small kernel with `/proc`, in which much goes on. */
export class Scene {
  readonly h = new Hand(false)
  /** Everybody, also those that have ended. */
  readonly tasks: Task[] = []
  constructor(protected readonly dice: Dice) {
    this.h.addProc()
    this.h.world.programs.beFirst(0)
    this.people()
    this.numbers()
  }
  /** Children, threads, and some that have stopped or ended. */
  private people(): void {
    const { dice, h } = this
    const { kernel, tasks } = h.world
    const parents = this.tasks
    parents.push(...tasks)
    for (let count = dice.below(8); count > 0; count--) {
      const slot = this.h.world.processes.fork(dice.of(parents).slot)
      const child = makeTask(slot, kernel.proc(slot, P.Pid))
      setProcessWord(kernel, slot, P.Worker, OTHER)
      parents.push(child)
    }
    for (const { slot } of parents)
      for (let count = dice.below(3); count > 0; count--)
        if (this.h.world.programs.spawnThread(slot, 0, 0) < 0)
          throw new Error("no thread for the process")
    for (const { pid } of parents.slice(tasks.length))
      if (dice.rarely(4)) this.h.world.signals.kill(pid, Signal.STOP)
    for (const { slot } of parents.slice(tasks.length))
      if (dice.rarely(4)) this.h.world.processes.end(slot, 0)
  }
  /** What is only told, and not looked at by anybody else here. */
  private numbers(): void {
    const { dice } = this
    const { kernel, words } = this.h.world
    for (const row of this.rows()) {
      for (const field of [P.Cpu, P.CpuPast, P.CpuChildren, P.Pages, P.Group, P.Session])
        setProcessWord(kernel, row, field, dice.number())
      for (const field of [P.Uid, P.Gid])
        setProcessWord(kernel, row, field, dice.rarely(5) ? -dice.number() : dice.number())
      setProcessWord(kernel, row, P.Active, dice.below(2))
      // One in three was woken and hasn't gone on yet.
      if (dice.rarely(2))
        fallsAsleep(kernel, row, kernel.proc(row, P.Wake) - (dice.rarely(3) ? 1 : 0))
      setProcessWord(kernel, row, P.Terminal, dice.below(3) * (1 + dice.below(MAX_TERMINALS)))
      if (kernel.proc(row, P.Terminal) > MAX_TERMINALS)
        setProcessWord(kernel, row, P.Terminal, -NOBODY)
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
    const { world } = this.h
    const { words } = world
    if (dice.rarely(2)) {
      const args = dice.bytes(dice.rarely(8) ? MOST_BYTES : 40)
      const [path, name] = [asText(dice.bytes(30)), asText(dice.bytes(20))]
      this.runs(row, { path, args, name })
    } else this.name(row, asText(dice.bytes(20)))
    const at = COMMAND_BASE + row * COMMAND_WORDS
    const started = clock.now + clock.ahead + dice.number() - dice.number() / 3
    new Float64Array(words.buffer, words.byteOffset)[(at + C.Started) >> 1] = started
    // Somebody was ended while it changed this.
    if (dice.rarely(9)) words[at + C.Seq]! |= 1
  }
  /** Only a process has a program. Of a thread it is the name. */
  private runs(row: number, runs: Runs): void {
    const { world } = this.h
    if (world.kernel.proc(row, P.Home) === row) begins(world, row, runs)
    else this.name(row, runs.name)
  }
  private name(row: number, name: string): void {
    const { world } = this.h
    const { kernel } = world
    const home = kernel.proc(row, P.Home)
    const mayCall = kernel.proc(home, P.State) === ProcState.Running && !kernel.isStopped(home)
    if (mayCall) return rename(world, makeTask(home, kernel.proc(home, P.Pid)), name, row)
    // It had this name before it was stopped or ended.
    const at = (COMMAND_BASE + row * COMMAND_WORDS + C.Name) * WORD_BYTES
    const bytes = new Uint8Array(world.words.buffer, world.words.byteOffset + at, NAME_BYTES + 1)
    bytes.fill(0)
    bytes.set(asBytes(kept(name)))
  }
  protected rows(): number[] {
    const { kernel, at } = this.h.world
    return Array.from({ length: at.processes }, (_, row) => row).filter(
      (row) => kernel.proc(row, P.State) !== ProcState.Free,
    )
  }
}
