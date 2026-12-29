/** The terminal fields that the page can inspect before or after a call. */
import { type Kernel, T, TERMINAL_BASE } from "../core.ts"

type Tables = Pick<Kernel, "words">

export const terminalPlace = (terminal: number, word: number): number =>
  TERMINAL_BASE + terminal * T.WORDS + word
/** What the row of a terminal has in this word. */
export const terminalWord = ({ words }: Tables, terminal: number, word: number): number =>
  Atomics.load(words, terminalPlace(terminal, word))
export const isOpen = (kernel: Tables, terminal: number): boolean =>
  terminalWord(kernel, terminal, T.State) !== 0
