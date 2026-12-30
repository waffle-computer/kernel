/** Look at committed changes, including one whose Worker died before it could give the lock back. */
import { DentryField, Head, InodeField } from "../../../../kernel/tables/store.ts"
import { F, FD_FILE, I, P } from "../../../../kernel/tables/layout.ts"
import { HandleField, KernelRows, ModuleRows } from "../../../kernel/core.ts"
import { ROOT_INO } from "../../../../kernel/tables/files.ts"
import { CallWatch } from "../calls.ts"
import { AT, rowOf } from "../tables.ts"
import { MOST, Saw, slotOf } from "./plan.ts"

const { FIFO_BASE, Fifo } = ModuleRows
const { FILE_BASE, PIPE_BASE } = KernelRows
const FIRST_ENTRY = AT.base + AT.inode + ROOT_INO * InodeField.WORDS + InodeField.FIRST
const UNDO = AT.base + Head.UNDO

export class FifoWatch extends CallWatch {
  private moved: { pipe: number; kind: Saw; bytes: number } | undefined

  override stored(address: number, old: number, now: number): void {
    super.stored(address, old, now)
    if (address === UNDO && old > 0 && now <= 0) return this.committed()
    const word = address - PIPE_BASE
    if (word < 0 || word >= AT.pipes * I.WORDS || now <= old) return
    const field = word % I.WORDS
    if (field !== I.Head && field !== I.Tail) return
    const kind = field === I.Head ? Saw.PUT : Saw.TOOK
    this.moved = { pipe: Math.floor(word / I.WORDS), kind, bytes: now - old }
  }

  private committed(): void {
    const { note, peek } = this.watching
    // The root has just one name, or none between unlink and mkfifo.
    const entry = peek(FIRST_ENTRY)
    const child = AT.base + AT.dentry + entry * DentryField.WORDS + DentryField.CHILD
    note(Saw.NAME, entry === 0 ? 0 : peek(child))
    for (let actor = 0; actor < MOST; actor++) this.held(actor)
    if (!this.moved) return
    const { kind, pipe, bytes } = this.moved
    note(kind, pipe, bytes)
    this.moved = undefined
  }

  private held(actor: number): void {
    const { note, peek } = this.watching
    const row = rowOf(slotOf(actor))
    // Rust keeps the file on the thread until open returns. TypeScript binds it at once.
    // A close can give up the descriptor before it drops the file.
    const held = peek(row + P.Fds) & FD_FILE || peek(row + P.Uses) || peek(row + P.Closing)
    if (!held) return note(Saw.FREE, actor)
    const file = FILE_BASE + (held - 1) * F.WORDS
    const handle = peek(file + F.Aux)
    const inode = peek(AT.base + AT.handle + handle * HandleField.WORDS + HandleField.INODE)
    const fifo = FIFO_BASE + peek(file + F.Target) * Fifo.WORDS
    const behind = peek(fifo + Fifo.Inode)
    if (behind !== inode) note(Saw.WRONG, actor, inode, behind)
    note(Saw.HELD, actor, inode, peek(fifo + Fifo.Pipe))
  }
}
