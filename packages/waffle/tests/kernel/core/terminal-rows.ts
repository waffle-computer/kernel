/** Expected terminal rows for a fresh page without a session or any keyboard input. */
import type { Findings } from "./findings.ts"
import { defaultTermios, Lflag, Oflag, TermiosWord } from "../../../kernel/tables/termios.ts"
import { FileType } from "../../../kernel/tables/files.ts"
import { L as LineWord, Master, Y as TerminalRow } from "../../../kernel/tables/terminal.ts"
import { T } from "../../../kernel/tables/layout.ts"
import { TERMINAL_BASE } from "../core.ts"
import { TYPE_SHIFT } from "../../../store/log/records.ts"

const IN_USE = 1
const INPUT_OVER = 1
const SIDE_MODE = (FileType.CHAR << TYPE_SHIFT) | 0o620

/** The first terminal gets the first block. Every ring, wait list and unused word starts empty. */
export function freshTerminal(
  rows: number,
  columns: number,
  owner: number,
  unseen: boolean,
): Int32Array {
  const expected = new Int32Array(T.WORDS)
  expected[T.State] = IN_USE
  expected[T.Rows] = rows
  expected[T.Columns] = columns
  expected[TerminalRow.Owner] = owner
  expected[TerminalRow.Master] = Master.PAGE
  expected[TerminalRow.Mode] = SIDE_MODE
  const flags = defaultTermios()
  if (unseen) {
    flags[TermiosWord.OFLAG]! &= ~Oflag.OPOST
    flags[TermiosWord.LFLAG]! &= ~Lflag.ECHO
    expected[TerminalRow.InputOver] = INPUT_OVER
  }
  expected.set(flags, T.Termios)
  return expected
}

export function checkTerminal(
  f: Findings,
  what: string,
  words: Int32Array,
  expected: Int32Array,
): void {
  for (const [field, value] of expected.entries())
    f.equal(`${what}, terminal word ${field}`, words[TERMINAL_BASE + field], value)
}

/** With the slave still open, only the master and the output cursor change on drain. */
export function afterDrain(words: Int32Array, bytes: number): Int32Array {
  const expected = words.slice(TERMINAL_BASE, TERMINAL_BASE + T.WORDS)
  expected[TerminalRow.Master] = Master.NOBODY
  expected[T.Rules + LineWord.OutTail] = bytes
  return expected
}
