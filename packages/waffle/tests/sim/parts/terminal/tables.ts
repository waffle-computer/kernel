/** The memory under test, with a terminal in it, and how every actor reaches it. */
import { FdFlag } from "../../../../kernel/abi/wire.ts"
import {
  Access,
  Cc,
  CC_BYTE,
  defaultTermios,
  Disposition,
  FILE_ACCESS,
  Iflag,
  type Kernel,
  KernelRows,
  Lflag,
  Master,
  P,
  PAGE_OWNER,
  Signal,
  Terminals,
  TermiosWord,
} from "../../../kernel/core.ts"
import {
  formatTables,
  PAGES_WORKER,
  type Tables as OfPart,
  tablesFor,
  tablesForPage,
} from "../tables.ts"
import { Mode, SHELLS_GROUP, shellOf, type TerminalPlan } from "./plan.ts"

const { T, TERMINAL_BASE } = KernelRows
export interface Tables extends OfPart {
  readonly terminals: Terminals
}
/** The only one. */
export const TERMINAL = 0
export const ROW = TERMINAL_BASE + TERMINAL * T.WORDS
export const FD = 0
const [ROWS, COLUMNS] = [24, 80] as const
export const FIRST_SIZE = [ROWS, COLUMNS] as const
/** The page's own process, and the shell. */
export const [PAGES_OWN, LEADER] = [0, 1] as const
export const slotOf = (program: number): number => LEADER + 1 + program
export const programIn = (slot: number): number => slot - slotOf(0)

const withTerminals = (tables: OfPart): Tables => ({
  ...tables,
  terminals: new Terminals(tables.kernel),
})
export const tablesOf = (memory: SharedArrayBuffer, number: number): Tables =>
  withTerminals(tablesFor(memory, number))
export const tablesOfPage = (memory: SharedArrayBuffer): Tables =>
  withTerminals(tablesForPage(memory))

/** With `TIMED`: so many keys, or those of a tenth of a second. */
export const [LEAST_KEYS, TENTHS] = [5, 1] as const
export function settingsOf(mode: Mode, holdsBack: boolean): Int32Array {
  const words = defaultTermios()
  words[TermiosWord.IFLAG]! |= Iflag.IXON
  if (holdsBack) words[TermiosWord.LFLAG]! |= Lflag.TOSTOP
  if (mode !== Mode.LINES) words[TermiosWord.LFLAG]! &= ~Lflag.ECHO
  if (mode === Mode.LINES || mode === Mode.SILENT) return words
  words[TermiosWord.LFLAG]! &= ~Lflag.ICANON
  if (mode !== Mode.TIMED) return words
  const keys = new Uint8Array(words.buffer, CC_BYTE)
  keys[Cc.MIN] = LEAST_KEYS
  keys[Cc.TIME] = TENTHS
  return words
}
const NO_MODE = -1
/** Which of the modes the terminal is in. */
export function modeOf({ words }: Kernel, { holdsBack }: TerminalPlan): number {
  const at = ROW + T.Termios
  const modes = [Mode.LINES, Mode.SILENT, Mode.KEYS, Mode.TIMED]
  const isIn = (mode: Mode): boolean =>
    settingsOf(mode, holdsBack).every((word, i) => words[at + i] === word)
  return modes.find(isIn) ?? NO_MODE
}
/** The process that leads a group: its first program, or the shell. */
export const leaderOf = ({ groups }: TerminalPlan, group: number): number =>
  group === SHELLS_GROUP ? LEADER : slotOf(groups.indexOf(group))

/** The page opens a terminal and a shell in it, which has started the programs. The page keeps nothing open itself. */
export function furnish(memory: SharedArrayBuffer, plan: TerminalPlan): void {
  formatTables(memory)
  const { kernel, terminals } = tablesOf(memory, PAGE_OWNER)
  const terminal = kernel.update(() => terminals.create(Master.PAGE, ROWS, COLUMNS))
  kernel.words.set(settingsOf(plan.mode, plan.holdsBack), ROW + T.Termios)
  const shell = kernel.fork(kernel.createHost(PAGES_WORKER))
  kernel.setsid(shell)
  const flags = (Access.Read | Access.Write) << FILE_ACCESS
  const fd = kernel.update(() => terminals.open(shell, terminal, flags, 0, true))
  if (terminal !== TERMINAL || shell !== LEADER || fd !== FD) throw new Error("no shell")
  /** An open file of its own, because its flags say for everybody who has it whether calls may wait. */
  const neverWait = (slot: number): void => {
    kernel.close(slot, FD)
    const own = flags | FdFlag.NONBLOCK
    if (kernel.update(() => terminals.open(slot, terminal, own, 0, false)) !== FD)
      throw new Error("no terminal for a program that never waits")
  }
  for (const [program, group] of plan.groups.entries()) {
    const slot = kernel.fork(shell)
    kernel.setpgid(shell, slot, kernel.proc(leaderOf(plan, group), P.Pid))
    kernel.setProc(slot, P.Worker, program)
    if (plan.writers[program]?.polls) neverWait(slot)
  }
  // As every shell does it, or it would stop itself.
  for (const signal of [Signal.INT, Signal.TTIN, Signal.TTOU])
    kernel.dispose(shell, signal, Disposition.Ignore, false)
  kernel.setProc(shell, P.Worker, shellOf(plan))
  const front = kernel.proc(leaderOf(plan, plan.groups[0]!), P.Pid)
  kernel.update(() => kernel.set(ROW + T.Foreground, front))
}
