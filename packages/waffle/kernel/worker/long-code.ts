/**
 * A loop check counts one turn of a loop as one, however long its body is. A program of 1 MB can so keep a Worker for
 * seconds between two checks. This finds where a function can run on for more than `MOST` instructions without one, and
 * there the instructions are counted too. Compilers hardly ever make such code, so it is only looked for in programs that
 * nobody vouches for.
 */
import { branchTable, Cursor, Op, tryTable } from "./wasm-code.ts"

/** Instructions from one place that counts to the next. A loop check comes at the latest after 4096 times as many. */
export const MOST = 256
/** What an instruction counts, beside a byte that is moved. */
export const BYTES_PER_INSTRUCTION = 16
/** Every call sets all locals to zero. From this many on they are counted. */
export const MANY_LOCALS = 256
/**
 * More are refused. WebKit holds the Worker while it gets a function ready, for a time that grows with the square of its
 * locals: 10 to 40 ms for 10,000 of them, 500 ms for 49,000. Three bytes are enough to ask for that. An engine takes 50,000.
 * The largest function of the system image has 630.
 */
export const MOST_LOCALS = 10_000

const NOBODY = -1
interface Block {
  readonly isLoop: boolean
  /** The longest way to the `end`, or `NOBODY` if no branch goes there. */
  atEnd: number
  /** The way up to an `if`, for its other half. */
  readonly before: number
  hasElse: boolean
  readonly isIf: boolean
}
const LEAVES: ReadonlySet<number> = new Set([
  Op.UNREACHABLE,
  Op.RETURN,
  Op.THROW,
  Op.THROW_REF,
  Op.RETURN_CALL,
  Op.RETURN_CALL_INDIRECT,
])

export class LongWays {
  /** Instructions since the last place that counts, on the longest way to here. */
  private way = 0
  private isDead = false
  private readonly blocks: Block[] = []
  constructor(
    private readonly source: Uint8Array,
    private readonly count: (at: number) => void,
  ) {}

  see(op: number, at: number): void {
    if (!this.isDead && ++this.way >= MOST) {
      this.count(at)
      this.way = 0
    }
    if (LEAVES.has(op)) this.isDead = true
    else if (op <= Op.BR_TABLE || op === Op.TRY_TABLE) this.follow(op, at)
  }
  private follow(op: number, at: number): void {
    switch (op) {
      case Op.BLOCK:
      case Op.LOOP:
      case Op.IF:
        return this.open(op)
      case Op.TRY_TABLE:
        // A call may throw anywhere inside, so the longest way there is can lead to each clause.
        tryTable(this.after(at), (label) => this.branch(label, MOST))
        return this.open(op)
      case Op.ELSE:
        return this.other()
      case Op.END:
        return this.close()
      case Op.BR_TABLE:
        branchTable(this.after(at), (label) => this.branch(label, this.way))
        this.isDead = true
        return
      case Op.BR:
      case Op.BR_IF:
        this.branch(this.after(at).u32(), this.way)
        this.isDead ||= op === Op.BR
    }
  }
  private after(at: number): Cursor {
    return new Cursor(this.source, at + 1)
  }
  private open(op: number): void {
    this.blocks.push({
      isLoop: op === Op.LOOP,
      isIf: op === Op.IF,
      atEnd: NOBODY,
      before: this.way,
      hasElse: false,
    })
  }
  /** Going back to the head of a loop meets its loop check. */
  private branch(label: number, way: number): void {
    const block = this.blocks[this.blocks.length - 1 - label]
    if (block && !block.isLoop) block.atEnd = Math.max(block.atEnd, way)
  }
  private other(): void {
    const block = this.blocks[this.blocks.length - 1]!
    if (!this.isDead) block.atEnd = Math.max(block.atEnd, this.way)
    block.hasElse = true
    this.way = block.before
    this.isDead = false
  }
  private close(): void {
    const block = this.blocks.pop()
    if (!block) return
    const skipped = block.isIf && !block.hasElse ? block.before : NOBODY
    this.way = Math.max(this.isDead ? 0 : this.way, block.atEnd, skipped)
    this.isDead = false
  }
}
