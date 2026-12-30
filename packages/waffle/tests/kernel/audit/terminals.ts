import {
  F,
  FILE_BASE,
  LEAVING,
  MAX_TERMINALS,
  P,
  ProcState,
  Signal,
  T,
} from "../../../kernel/tables/layout.ts"
import { Flow, L, RINGS, Y, TtyCall } from "../../../kernel/tables/terminal.ts"
import { Kind } from "../../../kernel/tables/kinds.ts"
import { MAX_FILES, TERMINAL_BASE } from "../core.ts"
import { type KernelTables, processRow } from "./processes.ts"

function canRun(words: Int32Array, slot: number): boolean {
  const row = processRow(slot)
  if (words[row + P.State] !== ProcState.Running) return false
  const kill = Atomics.load(words, row + P.Kill)
  if (kill === Signal.KILL || kill === LEAVING) return true
  const home = Atomics.load(words, row + P.Home)
  return Atomics.load(words, processRow(home) + P.Stopped) === 0
}

/** The page can advance RawHead and OutTail without the lock. Read those words atomically. */
function checkRings(words: Int32Array, terminal: number, row: number, wrong: string[]): void {
  const waiting = (Atomics.load(words, row + L.RawHead) - words[row + L.RawTail]!) | 0
  const head = words[row + L.OutHead]!
  const shown = words[row + L.Flow] === Flow.RUNNING ? head : words[row + L.StopAt]!
  const tail = Atomics.load(words, row + L.OutTail)
  const visible = (shown - tail) | 0
  const room = RINGS.out - ((head - tail) | 0)
  const readable = (words[row + L.ReadHead]! - words[row + L.ReadTail]!) | 0
  if (waiting < 0 || visible < 0 || room < 0 || readable < 0)
    wrong.push(
      `terminal ${terminal}: waiting ${waiting}, visible ${visible}, room ${room}, readable ${readable}`,
    )
}

export function auditTerminals({ words }: KernelTables): string[] {
  const wrong: string[] = []
  const open = new Int32Array(MAX_TERMINALS)
  for (let row = FILE_BASE; row < FILE_BASE + MAX_FILES * F.WORDS; row += F.WORDS)
    if (words[row + F.Kind] === Kind.TERMINAL) open[words[row + F.Target]!]!++
  for (let terminal = 0; terminal < MAX_TERMINALS; terminal++) {
    const row = TERMINAL_BASE + terminal * T.WORDS
    if (!words[row + T.State]) {
      if (open[terminal])
        wrong.push(`terminal ${terminal} is free, but ${open[terminal]} files name it`)
      continue
    }
    const slaves = words[row + Y.Slaves]
    if (slaves !== open[terminal])
      wrong.push(`terminal ${terminal}: ${slaves} files noted, ${open[terminal]} open`)
    const writer = words[row + Y.Writer]! - 1
    if (writer >= 0 && !canRun(words, writer))
      wrong.push(`terminal ${terminal}: row ${writer} holds up all others who write`)
    if (writer >= 0 && Atomics.load(words, processRow(writer) + P.TtyCall) !== TtyCall.WRITES)
      wrong.push(`terminal ${terminal}: row ${writer} doesn't say that it writes`)
    const reader = words[row + Y.Reader]! - 1
    if (reader >= 0 && !canRun(words, reader))
      wrong.push(`terminal ${terminal}: row ${reader} holds up all others who read`)
    if (
      reader >= 0 &&
      (Atomics.load(words, processRow(reader) + P.TtyCall) & TtyCall.KIND) !== TtyCall.READS
    )
      wrong.push(`terminal ${terminal}: row ${reader} doesn't say that it reads`)
    checkRings(words, terminal, row + T.Rules, wrong)
  }
  return wrong
}
