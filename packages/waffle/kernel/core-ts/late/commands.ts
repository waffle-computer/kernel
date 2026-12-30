import { sharedNow } from "../../../store/clock.ts"
import { COMMAND_BASE, COMMAND_WORDS, NONE } from "../../tables/layout.ts"
import { C, NAME_BYTES, type Runs, CommandReader } from "../../tables/commands.ts"
const TEXT_BYTES = (COMMAND_WORDS - C.Text) * 4


export class Commands extends CommandReader {
  private change(slot: number, work: (row: number) => void): void {
    const row = COMMAND_BASE + slot * COMMAND_WORDS
    // One that was cut short left it odd.
    Atomics.store(this.words, row + C.Seq, this.words[row + C.Seq]! | 1)
    work(row)
    Atomics.add(this.words, row + C.Seq, 1)
  }
  /** A new process runs what its parent does, until `exec`, and has the name of the thread that made it. */
  born(parent: number, slot: number, maker = parent): void {
    this.change(slot, (row) => {
      const { words } = this
      this.f64[(row + C.Started) >> 1] = sharedNow()
      if (parent === NONE) return void words.fill(0, row + C.Name, row + C.Text)
      const from = COMMAND_BASE + parent * COMMAND_WORDS
      const used = C.Text + ((words[from + C.PathBytes]! + words[from + C.ArgumentBytes]! + 3) >> 2)
      words.copyWithin(row + C.Name, from + C.Name, from + used)
      this.nameLike(row, maker)
    })
  }
  /** A thread has the name of the one that made it, until somebody gives it another. */
  threadBorn(maker: number, slot: number): void {
    this.change(slot, (row) => {
      this.f64[(row + C.Started) >> 1] = sharedNow()
      this.nameLike(row, maker)
    })
  }
  private nameLike(row: number, slot: number): void {
    const from = COMMAND_BASE + slot * COMMAND_WORDS
    this.words.copyWithin(row + C.Name, from + C.Name, from + C.PathBytes)
  }
  /** `exec`: another file, and the name of what was asked for, which can be a script. */
  runs(slot: number, { path, args, name }: Runs): void {
    this.change(slot, (row) => {
      const { words, bytes } = this
      const text = (row + C.Text) * 4
      const pathBytes = Math.min(path.length, TEXT_BYTES)
      const argumentBytes = Math.min(args.length, TEXT_BYTES - pathBytes)
      for (let i = 0; i < pathBytes; i++) bytes[text + i] = path.charCodeAt(i)
      for (let i = 0; i < argumentBytes; i++) bytes[text + pathBytes + i] = args[i]!
      words[row + C.PathBytes] = pathBytes
      words[row + C.ArgumentBytes] = argumentBytes
      this.putName(row, name.slice(name.lastIndexOf("/") + 1))
    })
  }
  rename(slot: number, name: string): void {
    this.change(slot, (row) => this.putName(row, name))
  }
  private putName(row: number, name: string): void {
    const at = (row + C.Name) * 4
    for (let i = 0; i <= NAME_BYTES; i++) this.bytes[at + i] = i < NAME_BYTES && i < name.length ? name.charCodeAt(i) : 0
  }
}
