/** Writes down what happens to open files, sockets and pipes, in the moment in which somebody stores it. */
import { Head } from "../../../../kernel/tables/store.ts"
import { KernelRows as K, ModuleRows as M } from "../../../kernel/core.ts"
import { MAX_SOCKETS } from "../../../../kernel/tables/rows.ts"
import { AT } from "../../lock/tables.ts"
import { CallWatch } from "../calls.ts"
import { lentTo } from "../tables.ts"
import { Saw } from "./plan.ts"

const UNDO = AT.base + Head.UNDO
interface Table {
  readonly base: number
  readonly words: number
  readonly rows: number
  readonly fields: ReadonlyMap<number, Saw>
}
const TABLES: readonly Table[] = [
  {
    base: K.FILE_BASE,
    words: K.F.WORDS,
    rows: K.MAX_FILES,
    fields: new Map([
      [K.F.Kind, Saw.FILE_KIND],
      [K.F.Target, Saw.FILE_TARGET],
    ]),
  },
  {
    base: K.PIPE_BASE,
    words: K.I.WORDS,
    rows: AT.pipes,
    fields: new Map([
      [K.I.State, Saw.PIPE_STATE],
      [K.I.Head, Saw.HEAD],
      [K.I.Tail, Saw.TAIL],
      [K.I.Bytes, Saw.ROOM],
    ]),
  },
  {
    base: M.SOCKET_BASE,
    words: M.Socket.WORDS,
    rows: MAX_SOCKETS,
    fields: new Map([
      [M.Socket.State, Saw.SOCKET_STATE],
      [M.Socket.Peer, Saw.PEER],
      [M.Socket.In, Saw.INCOMING],
    ]),
  },
]

export class SocketWatch extends CallWatch {
  /** Also from whoever undoes a change, with an atomic store for each word. */
  override stored(address: number, old: number, now: number): void {
    super.stored(address, old, now)
    if (address === UNDO && old > 0 && now <= 0) this.watching.note(Saw.COMMIT)
    for (const { base, words, rows, fields } of TABLES) {
      const at = address - base
      if (at < 0 || at >= rows * words) continue
      const what = fields.get(at % words)
      if (what !== undefined) this.watching.note(what, Math.floor(at / words), old, now)
    }
    const block = address - K.BLOCK_BASE
    if (block < 0 || block >= AT.blocks || lentTo(old) === lentTo(now)) return
    this.watching.note(Saw.LOAN, block, lentTo(old), lentTo(now))
  }
}
