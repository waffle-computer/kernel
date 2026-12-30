/** The memory under test, with a terminal in it, and how every actor reaches it. */
import {
  Cc,
  CC_BYTE,
  defaultTermios,
  Iflag,
  Lflag,
  TermiosWord,
} from "../../../../kernel/tables/termios.ts"
import { KernelRows, Terminals } from "../../../kernel/core.ts"
import type { Context } from "../../threads.ts"
import {
  type HasWords,
  type Tables as OfPart,
  tablesFor,
  tablesForPage,
  type WithFiles,
} from "../tables.ts"
import { Mode, SHELLS_GROUP, type TerminalPlan } from "./plan.ts"

const { T, TERMINAL_BASE } = KernelRows
/** With terminals in TypeScript, but only when the core is the one in that. */
interface WithTerminals {
  readonly terminals?: Terminals | undefined
}
export interface Tables extends OfPart, WithTerminals {}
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

const withTerminals = <T extends OfPart>(
  tables: T,
  { wasm }: Context<TerminalPlan>,
): T & WithTerminals => (wasm ? tables : { ...tables, terminals: new Terminals(tables.kernel) })
export const tablesOf = (context: Context<TerminalPlan>, number: number): Tables =>
  withTerminals(tablesFor(context, number), context)
export const tablesOfPage = (context: Context<TerminalPlan>): WithFiles & WithTerminals =>
  withTerminals(tablesForPage(context), context)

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
/** Which of the modes the terminal is in. Its row begins at `row`. */
export function modeOf({ words }: HasWords, row: number, { holdsBack }: TerminalPlan): number {
  const at = row + T.Termios
  const modes = [Mode.LINES, Mode.SILENT, Mode.KEYS, Mode.TIMED]
  const isIn = (mode: Mode): boolean =>
    settingsOf(mode, holdsBack).every((word, i) => words[at + i] === word)
  return modes.find(isIn) ?? NO_MODE
}
/** The process that leads a group: its first program, or the shell. */
export const leaderOf = ({ groups }: TerminalPlan, group: number): number =>
  group === SHELLS_GROUP ? LEADER : slotOf(groups.indexOf(group))
