/** Programs at one terminal on the real tables, with a page that draws and types, and with Workers that end at any access. */
import { PAGE_BYTES } from "../../../../memory/wasm-pages.ts"
import { Head } from "../../../../kernel/tables/store.ts"
import { KernelRows as K } from "../../../kernel/core.ts"
import { L, Y as TerminalRow } from "../../../../kernel/tables/terminal.ts"
import { P } from "../../../../kernel/tables/layout.ts"
import { TermiosWord } from "../../../../kernel/tables/termios.ts"
import { Seen, wordOf } from "../../lock/watch.ts"
import type { Subject, WasmAlone } from "../../threads.ts"
import { Called, CallWatch, isCall } from "../calls.ts"
import { nameOf } from "../names.ts"
import { AT, rowOf, TABLES_BYTES, usedRows } from "../tables.ts"
import { Page } from "./page.ts"
import { FIRST_PROGRAM, N, PAGE, Saw, senderOf, shellOf, type TerminalPlan } from "./plan.ts"
import { runProgram, runSender, runShell } from "./programs.ts"
import { check } from "./rules.ts"
import { furnish } from "./scene.ts"
import { ROW, tablesOf } from "./tables.ts"
import { auditTerminals } from "../../../kernel/audit/terminals.ts"

const { G, T } = K
/** How many words the running change has noted. At 0 all of it counts, or was undone. */
const NOTED = AT.base + Head.UNDO
const FIELDS: ReadonlyMap<number, Saw> = new Map([
  [T.Rules + L.RawTail, Saw.RAW],
  [T.Rules + L.OutHead, Saw.OUT],
  [T.Rules + L.ReadTail, Saw.READ],
  [T.Rules + L.EditHead, Saw.EDIT],
  [T.Rules + L.Flow, Saw.FLOW],
  [T.Termios + TermiosWord.LFLAG, Saw.FLAGS],
  [T.Foreground, Saw.FRONT],
  [TerminalRow.Master, Saw.MASTER],
])
class TerminalWatch extends CallWatch {
  /** Something here has changed, and may still be undone. */
  private isOpen = false
  override changed(address: number, old: number, now: number): void {
    super.changed(address, old, now)
    if (address === ROW + T.Rules + L.OutTail) return this.watching.note(Saw.TAIL, old, now)
    if (address === ROW + T.Rules + L.Shown) return this.watching.note(Saw.SHOWN, old, now)
    if (address === ROW + T.Rules + L.Taken) this.watching.note(Saw.TAKEN, old, now)
  }
  /** Also from `changed`. */
  override stored(address: number, old: number, now: number): void {
    super.stored(address, old, now)
    if (address === NOTED) return this.closes(now)
    if (address === ROW + T.Rules + L.RawHead) return this.watching.note(Saw.TYPED, old, now)
    if (address === ROW + TerminalRow.ReadWait) return this.watching.note(Saw.WAITING, old, now)
    const what = FIELDS.get(address - ROW)
    if (what !== undefined) return this.opens(what, old, now)
    const inRow = address - rowOf(0)
    if (inRow < 0 || inRow >= AT.processes * P.WORDS || inRow % P.WORDS !== (P.Stopped as number))
      return
    this.opens(Saw.STOPPED, Math.floor(inRow / P.WORDS), now)
  }
  /** Also for a word that nobody calls. */
  override sleeps(address: number, limitMs: number): void {
    super.sleeps(address, limitMs)
    if (wordOf(address) === undefined && !isCall(address))
      this.watching.note(Called.SLEEPS, address)
  }
  override wakes(address: number, actors: readonly number[]): void {
    super.wakes(address, actors)
    if (isCall(address)) this.watching.note(Saw.WOKEN, address)
  }
  private opens(what: Saw, a: number, b: number): void {
    this.isOpen = true
    this.watching.note(what, a, b)
  }
  private closes(noted: number): void {
    if (noted !== 0 || !this.isOpen) return
    this.isOpen = false
    this.watching.note(Saw.WHOLE)
  }
}

export const subject: Subject<TerminalPlan> = {
  sizes: [TABLES_BYTES],
  setUp: ([memory], plan, alone) => furnish(memory!, plan, alone),
  act(context) {
    const { me, plan, atRisk } = context
    if (me === PAGE) return new Page(context).run()
    const number = me - FIRST_PROGRAM
    const tables = tablesOf(context, number)
    tables.kernel.mutex.chaos = atRisk
    if (number === senderOf(plan)) return runSender(context, tables)
    return number === shellOf(plan) ? runShell(context, tables) : runProgram(context, tables)
  },
  watch: (watching) => new TerminalWatch(watching),
  check(rules, { plan, memories: [memory], notes }, alone) {
    const words = new Int32Array(memory!)
    check(rules, notes, plan, memory!, {
      front: firstFront(plan, alone),
      left: {
        processes: usedRows(words, K.PROC_BASE, AT.processes, P.WORDS, P.State),
        files: usedRows(words, K.FILE_BASE, K.MAX_FILES, K.F.WORDS, K.F.Kind),
        pipes: usedRows(words, K.PIPE_BASE, AT.pipes, K.I.WORDS, K.I.State),
        blocks: usedRows(words, K.BLOCK_BASE, AT.blocks, 1, 0),
        notes: words[G.Notes]!,
        terminals: words[ROW + T.State]!,
      },
      wrong: auditTerminals({ words, at: AT }),
    })
  },
  nameOf: (_memory, address) => nameOf(address),
  noteOf: (kind) => N[kind] ?? Saw[kind] ?? Called[kind] ?? Seen[kind]!,
}
/** The group that is in front at first, in a memory like the one that the run began with. */
function firstFront(plan: TerminalPlan, alone: WasmAlone | undefined): number {
  const other = alone && { ...alone, memory: likeThatOf(alone) }
  const memory = other?.memory.buffer ?? new SharedArrayBuffer(TABLES_BYTES)
  furnish(memory as SharedArrayBuffer, plan, other)
  return new Int32Array(memory)[ROW + T.Foreground]!
}
function likeThatOf({ memory: { buffer } }: WasmAlone): WebAssembly.Memory {
  const pages = buffer.byteLength / PAGE_BYTES
  return new WebAssembly.Memory({ initial: pages, maximum: pages, shared: true })
}
