/** The terminals of a system: their settings, and what is typed, printed and shown. */
import { Cc, CC_BYTE, TermiosWord } from "../../../../kernel/tables/termios.ts"
import {
  Flow,
  L as LineWord,
  Master,
  RINGS,
  Y as TerminalRow,
} from "../../../../kernel/tables/terminal.ts"
import { MAX_TERMINALS, T, WORD_BYTES } from "../../../../kernel/tables/layout.ts"
import { TERMINAL_BASE } from "../../core.ts"
import { blockAt, heldIn, type Lists, type Part, type Seen, waiting } from "./seen.ts"
import { fieldsOf, isSaid, named, octal, rowOf } from "./words.ts"

const LINE = fieldsOf(LineWord, { Flow: named(Flow), Literal: isSaid }, [
  // Where the rings begin and end. Their bytes are told.
  "RawTail",
  "OutHead",
  "ReadTail",
  "ReadHead",
  "EditHead",
  "LineTail",
  "LineHead",
  "RawHead",
  "OutTail",
  "Shown",
  // Told below, as long as they mean something.
  "StopAt",
  "MarkAt",
  "MarkColumn",
  "MarkOrigin",
  "STATE_WORDS",
])
/** The words of a terminal in front of and behind those of its lines. */
const TERMINAL = {
  told: fieldsOf(T, {}, ["State", "Input", "Output", "Termios", "Rules"]).told.concat(
    fieldsOf(
      TerminalRow,
      { Master: named(Master), HadSlave: isSaid, Locked: isSaid, InputOver: isSaid, Mode: octal },
      ["Block", "ReadWait", "RoomWait", "MasterWait", "END"],
    ).told,
  ),
}
const LISTS: Lists = [
  ["to read", TerminalRow.ReadWait],
  ["for room", TerminalRow.RoomWait],
  ["on the other side", TerminalRow.MasterWait],
]
const SETTINGS = ["IFLAG", "OFLAG", "CFLAG", "LFLAG", "LINE", "ISPEED", "OSPEED"] as const
const KEYS = 32

/** The rings of a terminal, one behind the other in its block, and the words that say what is in them. */
const READ = { from: RINGS.lines * WORD_BYTES + RINGS.raw, size: RINGS.read } as const
const OUT = { from: READ.from + RINGS.read, size: RINGS.out } as const
const RINGS_AT = [
  {
    name: "typed",
    from: RINGS.lines * WORD_BYTES,
    size: RINGS.raw,
    tail: LineWord.RawTail,
    head: LineWord.RawHead,
  },
  { name: "to read", ...READ, tail: LineWord.ReadTail, head: LineWord.ReadHead },
  { name: "unfinished line", ...READ, tail: LineWord.ReadHead, head: LineWord.EditHead },
  { name: "printed", ...OUT, tail: LineWord.OutTail, head: LineWord.OutHead },
  // The page reads only up to `Shown`.
  { name: "not shown yet", ...OUT, tail: LineWord.Shown, head: LineWord.OutHead },
] as const

/** Where finished lines end, from the first byte that nobody has read. */
function lineEnds({ words }: Seen, block: number, rules: number): string | undefined {
  const [first, end] = [LineWord.LineTail, LineWord.LineHead].map((field) => words[rules + field]!)
  const count = (end! - first!) | 0
  if (count === 0) return undefined
  if (count < 0 || count > RINGS.lines) return `${count} lines of ${RINGS.lines}`
  const start = words[rules + LineWord.ReadTail]!
  const ends = Array.from({ length: count }, (_, i) => {
    const place = ((first! + i) >>> 0) % RINGS.lines
    return words[block / WORD_BYTES + place]! - start
  })
  return ends.join(" ")
}
/** What the rules note while the output is stopped. As long as it runs they begin each time with a new mark. */
function whileStopped({ words }: Seen, rules: number, said: Record<string, string>): void {
  const word = (field: LineWord): number => words[rules + field]!
  if (word(LineWord.Flow) === Flow.RUNNING) return
  const end = word(LineWord.OutHead)
  const [stop, mark] = [LineWord.StopAt, LineWord.MarkAt].map((field) => (end - word(field)) | 0)
  said["stopped before"] = `${stop} bytes`
  said["a signal takes back"] =
    `${mark} bytes, to column ${word(LineWord.MarkColumn)} of a line from ${word(LineWord.MarkOrigin)}`
}
function settings({ words, bytes }: Seen, at: number, said: Record<string, string>): void {
  for (const name of SETTINGS) {
    const value = words[at + TermiosWord[name]]!
    said[name.toLowerCase()] = octal(value & (name === "LINE" ? 0xff : -1), 0) ?? "0"
  }
  for (let key = 0; key < KEYS; key++) {
    const value = bytes[at * WORD_BYTES + CC_BYTE + key]!
    if (value !== 0) said[`key ${Cc[key]?.toLowerCase() ?? key}`] = String(value)
  }
}
export const terminals: Part = (seen, all) => {
  const { words } = seen
  for (let terminal = 0; terminal < MAX_TERMINALS; terminal++) {
    const row = TERMINAL_BASE + terminal * T.WORDS
    if (words[row + T.State] === 0) continue
    const rules = row + T.Rules
    const said = rowOf(words, row, TERMINAL)
    Object.assign(said, rowOf(words, rules, LINE))
    settings(seen, row + T.Termios, said)
    const block = blockAt(seen, words[row + TerminalRow.Block]!)
    for (const { name, from, size, tail, head } of RINGS_AT) {
      const ring = { from: block + from, size, tail: rules + tail, head: rules + head }
      const held = heldIn(seen, ring)
      if (held !== undefined) said[name] = held
    }
    const ends = lineEnds(seen, block, rules)
    if (ends !== undefined) said["lines end at"] = ends
    whileStopped(seen, rules, said)
    waiting(seen, row, LISTS, said)
    all.set(`terminal ${terminal}`, said)
  }
}
