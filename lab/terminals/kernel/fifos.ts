/**
 * FIFOs. The name is a node of the file store, and the bytes are in one of the kernel's pipes, which is there as long as
 * somebody has the FIFO open. Opening takes two steps, because it may have to wait. The first is part of the change that
 * opens the file, so the descriptor, the handle and the count of readers or writers come to be together. The second lets
 * those go on who waited for this end, and waits until somebody has opened the other one.
 */
import { type FileType, type Kernel, Ready } from "../../combined/kernel/kernel.ts"
import { Access, Errno, F, FILE_ACCESS, FILE_BASE, FileKind, I, MAX_FILES, NONE, PIPE_BASE, PIPE_BUF } from "../../combined/kernel/layout.ts"
import { Kind, NONBLOCK } from "./kinds.ts"
import { Fifo, FIFO_BASE, MAX_FIFOS } from "./rows.ts"

const ENXIO = 60
const rowOf = (fifo: number): number => FIFO_BASE + fifo * Fifo.WORDS
const pipeRow = (pipe: number): number => PIPE_BASE + pipe * I.WORDS

export class Fifos implements FileType {
  constructor(readonly kernel: Kernel) {
    kernel.types[Kind.FIFO] = this
  }
  private get(fifo: number, word: Fifo): number {
    return this.kernel.words[rowOf(fifo) + word]!
  }
  private put(fifo: number, word: Fifo, value: number): void {
    this.kernel.set(rowOf(fifo) + word, value)
  }
  private accessOf(file: number): number {
    return this.kernel.fileWord(file, F.Flags) >> FILE_ACCESS
  }
  pipeOf(file: number): number {
    return this.get(this.kernel.fileWord(file, F.Object), Fifo.Pipe)
  }
  handleOf(file: number): number {
    return this.kernel.fileWord(file, F.Aux)
  }
  private find(inode: number): number {
    for (let fifo = 0; fifo < MAX_FIFOS; fifo++) if (this.get(fifo, Fifo.Inode) === inode) return fifo
    return NONE
  }
  private create(inode: number): number {
    const { kernel } = this
    const fifo = this.find(0)
    const pipe = fifo === NONE ? NONE : kernel.newPipe(kernel.pipeBlocks)
    if (pipe === NONE) return NONE
    kernel.set(pipeRow(pipe) + I.Readers, 0)
    kernel.set(pipeRow(pipe) + I.Writers, 0)
    this.put(fifo, Fifo.Inode, inode)
    this.put(fifo, Fifo.Pipe, pipe)
    return fifo
  }

  /** The first step. It answers a descriptor or an errno below zero. */
  attach(slot: number, inode: number, handle: number, flags: number, fdFlags: number): number {
    const { kernel } = this
    const access = flags >> FILE_ACCESS
    if (access === 0) return -Errno.INVAL
    const known = this.find(inode)
    const readers = known === NONE ? 0 : kernel.words[pipeRow(this.get(known, Fifo.Pipe)) + I.Readers]!
    if (access === Access.Write && flags & NONBLOCK && readers === 0) return -ENXIO
    const fifo = known === NONE ? this.create(inode) : known
    if (fifo === NONE) return -Errno.NFILE
    const row = pipeRow(this.get(fifo, Fifo.Pipe))
    const others = access === Access.Read ? Fifo.WriterOpens : Fifo.ReaderOpens
    const isAlone = kernel.words[row + (access === Access.Read ? I.Writers : I.Readers)] === 0
    // With both ends it has met somebody: itself.
    const met = access === (Access.Read | Access.Write) || !isAlone
    const seen = this.get(fifo, others) - (met ? 1 : 0)
    if (access & Access.Read) this.enter(fifo, row + I.Readers, Fifo.ReaderOpens)
    if (access & Access.Write) this.enter(fifo, row + I.Writers, Fifo.WriterOpens)
    const fd = kernel.attach(slot, Kind.FIFO as number, fifo, handle, flags, fdFlags)
    kernel.set(FILE_BASE + kernel.openingRow * F.WORDS + F.Own, seen)
    return fd
  }
  private enter(fifo: number, ends: number, opens: Fifo): void {
    this.kernel.set(ends, this.kernel.words[ends]! + 1)
    this.put(fifo, opens, (this.get(fifo, opens) + 1) | 0)
  }
  /** Whether somebody has had the other end open since this one was opened, or had it then. */
  private hasMet(file: number): boolean {
    const others = this.accessOf(file) === Access.Read ? Fifo.WriterOpens : Fifo.ReaderOpens
    return this.get(this.kernel.fileWord(file, F.Object), others) !== this.kernel.fileWord(file, F.Own)
  }
  /** The second step, made again after each wait. */
  meet(slot: number, file: number): number {
    const { kernel } = this
    return kernel.update(() => {
      const row = rowOf(kernel.fileWord(file, F.Object))
      const access = this.accessOf(file)
      if (access & Access.Read) kernel.wakeWaiters(row + Fifo.WantReader)
      if (access & Access.Write) kernel.wakeWaiters(row + Fifo.WantWriter)
      if (kernel.fileWord(file, F.Flags) & NONBLOCK || this.hasMet(file)) return 0
      return kernel.waitOn(slot, row + (access === Access.Read ? Fifo.WantWriter : Fifo.WantReader))
    })
  }

  closed(file: number): void {
    const fifo = this.kernel.fileWord(file, F.Object)
    const pipe = this.get(fifo, Fifo.Pipe)
    const access = this.accessOf(file)
    if (access & Access.Read) this.kernel.closeEnd(pipe, FileKind.PipeRead)
    if (access & Access.Write) this.kernel.closeEnd(pipe, FileKind.PipeWrite)
    // Nobody has it open, so what was not read is gone and the next one finds it empty.
    if (this.kernel.words[pipeRow(pipe) + I.State] === 0) this.put(fifo, Fifo.Inode, 0)
  }
  readiness(file: number, want: number): number {
    const { kernel } = this
    const { words } = kernel
    const pipe = this.pipeOf(file)
    const row = pipeRow(pipe)
    const access = this.accessOf(file)
    let ready = 0
    if (access & want & Access.Read && kernel.held(pipe) > 0) ready |= Ready.In
    if (access & want & Access.Write && words[row + I.Bytes]! - kernel.held(pipe) >= PIPE_BUF) ready |= Ready.Out
    // As on Linux, nobody has hung up before there was a writer.
    if (access & Access.Read && words[row + I.Writers] === 0 && this.hasMet(file)) ready |= Ready.Hup
    if (access & Access.Write && words[row + I.Readers] === 0) ready |= Ready.Err
    return ready
  }
  watch(file: number, _want: number, on: (list: number) => void): void {
    const access = this.accessOf(file)
    if (access & Access.Read) on(pipeRow(this.pipeOf(file)) + I.ReadWait)
    if (access & Access.Write) this.kernel.watchRoom(this.pipeOf(file), on)
  }

  private eachOpen(on: (file: number) => void): void {
    for (let file = 0; file < MAX_FILES; file++) if (this.kernel.fileWord(file, F.Kind) === (Kind.FIFO as number)) on(file)
  }
  countEnds(readers: Int32Array, writers: Int32Array): void {
    this.eachOpen((file) => {
      const access = this.accessOf(file)
      if (access & Access.Read) readers[this.pipeOf(file)]!++
      if (access & Access.Write) writers[this.pipeOf(file)]!++
    })
  }
  /** What is wrong with the table. */
  audit(): string[] {
    const wrong: string[] = []
    const used = new Set<number>()
    this.eachOpen((file) => void used.add(this.kernel.fileWord(file, F.Object)))
    for (let fifo = 0; fifo < MAX_FIFOS; fifo++) {
      const isTaken = this.get(fifo, Fifo.Inode) !== 0
      if (isTaken !== used.has(fifo)) wrong.push(`FIFO ${fifo} is ${isTaken ? "kept" : "free"}, but ${used.has(fifo) ? "somebody" : "nobody"} has it open`)
    }
    return wrong
  }
}
