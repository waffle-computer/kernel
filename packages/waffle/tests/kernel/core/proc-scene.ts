/** Many processes, threads and numbers for the tests of `/proc`, all by chance. */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Signal } from "../../../kernel/abi/wire.ts"
import { C } from "../../../kernel/core-ts/late/commands.ts"
import {
  COMMAND_BASE,
  COMMAND_WORDS,
  G,
  MAX_TERMINALS,
  P,
  ProcState,
  T,
  TERMINAL_BASE,
  Task,
  W,
  WORKER_BASE,
} from "../core.ts"
import { clock, OTHER } from "../world.ts"

/** More than any file of `/proc` says here. */
export const MOST_BYTES = 5000
/** No process has this number. */
export const NOBODY = 77_777

export class Dice {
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
export const asText = (bytes: Uint8Array): string => String.fromCharCode(...bytes)

/** A small kernel with `/proc`, in which much goes on. */
export class Scene {
  readonly h = new Hand(false)
  /** Everybody, also those that have ended. */
  readonly tasks: Task[] = []
  constructor(protected readonly dice: Dice) {
    this.h.addProc()
    this.h.world.kernel.beFirst(0)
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
      // One in three was woken and hasn't gone on yet.
      if (dice.rarely(2))
        kernel.fallsAsleep(row, kernel.proc(row, P.Wake) - (dice.rarely(3) ? 1 : 0))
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
  protected rows(): number[] {
    const { kernel, at } = this.h.world
    return Array.from({ length: at.processes }, (_, row) => row).filter(
      (row) => kernel.proc(row, P.State) !== ProcState.Free,
    )
  }
}
