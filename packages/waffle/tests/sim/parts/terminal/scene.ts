/** A terminal with a shell and its programs, before a run begins, whichever core the kernel has. */
import { FdFlag } from "../../../../kernel/abi/wire.ts"
import { Step } from "../../../../kernel/core/shared-numbers.ts"
import { Access, FILE_ACCESS, ROOT_UID, Signal } from "../../../../kernel/tables/layout.ts"
import { Ioctl, PtyFlag } from "../../../../kernel/tables/termios.ts"
import { KernelRows, Terminals } from "../../../kernel/core.ts"
import { Master } from "../../../../kernel/tables/terminal.ts"
import { SceneInRust } from "../../rust/scene.ts"
import type { WasmAlone } from "../../threads.ts"
import { setWorkerOf, type Scene, SceneInTypeScript } from "../scene.ts"
import { formatTables, PAGES_WORKER } from "../tables.ts"
import { shellOf, type TerminalPlan } from "./plan.ts"
import { FD, FIRST_SIZE, LEADER, leaderOf, ROW, settingsOf, TERMINAL } from "./tables.ts"

const { T } = KernelRows
/** What a request tells is where the core looks for it. */
const IS_ON_THE_STAGE = 1

interface TerminalScene extends Scene {
  /** The page makes a terminal, whose programs it draws. */
  makeTerminal(rows: number, columns: number): number
  /** A descriptor for a program. With `takes` the terminal becomes the one of its session. */
  openTerminal(slot: number, terminal: number, takes: boolean, neverWaits: boolean): number
  /** Of the terminal at this descriptor, as `tcsetattr` gets them. */
  setTermios(slot: number, fd: number, termios: Int32Array): void
  setForeground(slot: number, fd: number, group: number): void
  beginSession(slot: number): void
  /** Puts a child of `slot` into the group with this number. */
  setGroup(slot: number, child: number, group: number): void
}
class InTypeScript extends SceneInTypeScript implements TerminalScene {
  private readonly terminals = new Terminals(this.kernel)
  makeTerminal(rows: number, columns: number): number {
    const { kernel, terminals } = this
    return this.works(kernel.update(() => terminals.create(Master.PAGE, rows, columns)))
  }
  openTerminal(slot: number, terminal: number, takes: boolean, neverWaits: boolean): number {
    const { kernel, terminals } = this
    const access = (Access.Read | Access.Write) << FILE_ACCESS
    const flags = access | (neverWaits ? FdFlag.NONBLOCK : 0)
    return this.works(kernel.update(() => terminals.open(slot, terminal, flags, 0, takes)))
  }
  setTermios(_slot: number, _fd: number, termios: Int32Array): void {
    this.kernel.words.set(termios, ROW + T.Termios)
  }
  setForeground(_slot: number, _fd: number, group: number): void {
    const { kernel } = this
    kernel.update(() => kernel.set(ROW + T.Foreground, group))
  }
  beginSession(slot: number): void {
    this.works(this.kernel.setsid(slot))
  }
  setGroup(slot: number, child: number, group: number): void {
    this.works(this.kernel.setpgid(slot, child, group))
  }
}
class InRust extends SceneInRust implements TerminalScene {
  makeTerminal(rows: number, columns: number): number {
    return this.works(this.core.makeTerminal(rows, columns, ROOT_UID))
  }
  openTerminal(slot: number, terminal: number, takes: boolean, neverWaits: boolean): number {
    const flags = (takes ? 0 : PtyFlag.NOCTTY) | (neverWaits ? PtyFlag.NONBLOCK : 0)
    return this.works(this.core.openSide(slot, terminal, flags))
  }
  private tell(slot: number, fd: number, asked: Ioctl, words: Int32Array): void {
    const { calls, core } = this
    core.stage.set(new Uint8Array(words.buffer, words.byteOffset, words.byteLength))
    this.done(calls.set_terminal(core.caller(slot), fd, asked, IS_ON_THE_STAGE, Step.WHOLE))
  }
  setTermios(slot: number, fd: number, termios: Int32Array): void {
    this.tell(slot, fd, Ioctl.TCSETS, termios)
  }
  setForeground(slot: number, fd: number, group: number): void {
    this.tell(slot, fd, Ioctl.TIOCSPGRP, Int32Array.of(group))
  }
  beginSession(slot: number): void {
    this.works(this.calls.setsid(this.core.caller(slot)))
  }
  setGroup(slot: number, child: number, group: number): void {
    this.works(this.calls.setpgid(this.core.caller(slot), this.pidOf(child), group))
  }
}

/** The page opens a terminal and a shell in it, which has started the programs. The page keeps nothing open itself. */
export function furnish(
  memory: SharedArrayBuffer,
  plan: TerminalPlan,
  alone: WasmAlone | undefined,
): void {
  formatTables(memory)
  const scene: TerminalScene = alone
    ? new InRust(PAGES_WORKER, alone)
    : new InTypeScript(memory, PAGES_WORKER)
  const terminal = scene.makeTerminal(...FIRST_SIZE)
  const shell = scene.fork(scene.host())
  scene.beginSession(shell)
  const fd = scene.openTerminal(shell, terminal, true, false)
  if (terminal !== TERMINAL || shell !== LEADER || fd !== FD) throw new Error("no shell")
  scene.setTermios(shell, FD, settingsOf(plan.mode, plan.holdsBack))
  /** An open file of its own, because its flags say for everybody who has it whether calls may wait. */
  const neverWait = (slot: number): void => {
    scene.close(slot, FD)
    if (scene.openTerminal(slot, terminal, false, true) !== FD)
      throw new Error("no terminal for a program that never waits")
  }
  for (const [program, group] of plan.groups.entries()) {
    const slot = scene.fork(shell)
    scene.setGroup(shell, slot, scene.pidOf(leaderOf(plan, group)))
    setWorkerOf(memory, slot, program)
    if (plan.writers[program]?.polls) neverWait(slot)
  }
  // As every shell does it, or it would stop itself.
  for (const signal of [Signal.INT, Signal.TTIN, Signal.TTOU]) scene.ignores(shell, signal)
  setWorkerOf(memory, shell, shellOf(plan))
  scene.setForeground(shell, FD, scene.pidOf(leaderOf(plan, plan.groups[0]!)))
}
