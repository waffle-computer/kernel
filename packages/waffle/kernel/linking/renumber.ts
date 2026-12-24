/** Moves functions into another module, where everything that they name has another number. */
import { type Cursor, fail, i32, Misc, Op, type Part, skipType, walk } from "../worker/wasm-code.ts"
import { Bytes } from "./bytes.ts"
import { CarefulCursor } from "./careful-cursor.ts"

/** What a member's own numbers are in the merged module. */
export interface Numbers {
  readonly functions: ArrayLike<number>
  readonly globals: ArrayLike<number>
  /** Of these, all move by the same distance. */
  readonly types: number
  readonly elements: number
  readonly data: number
}

const REF_FUNC = 0xd2
const CALL_REF = 0x14
const RETURN_CALL_REF = 0x15
/** `(ref $type)` and `(ref null $type)`, which name a type in places where no compiler for C puts one. */
const TYPED_REFS: ReadonlySet<number> = new Set([0x63, 0x64])
/** A block's type is one byte with this bit, or the number of a type. */
const ONE_BYTE_TYPE = 0x40
const MORE = 0x80

/** The functions of one code section, one after the other and without their number. */
export function renumbered(
  source: Uint8Array,
  part: Part | undefined,
  numbers: Numbers,
): Uint8Array {
  if (!part) return new Uint8Array(0)
  const cursor = new CarefulCursor(source, part.from)
  const all = new Bytes()
  const mover = new Mover(source, numbers)
  for (let left = cursor.u32(); left > 0; left--) {
    const length = cursor.u32()
    const end = cursor.at + length
    const body = mover.move(cursor)
    if (cursor.at !== end) fail("a function whose end is elsewhere")
    all.u32(body.length)
    all.add(body)
  }
  return all.take()
}

/** Moves one function at a time. */
class Mover {
  private readonly body = new Bytes()
  /** Reads what follows an instruction, while the cursor of the walk is still before that. */
  private readonly ahead: Cursor
  private copied = 0
  constructor(
    private readonly source: Uint8Array,
    private readonly numbers: Numbers,
  ) {
    this.ahead = new CarefulCursor(source)
  }
  move(cursor: Cursor): Uint8Array {
    this.copied = cursor.at
    for (let groups = cursor.u32(); groups > 0; groups--) {
      cursor.u32()
      this.plainType(cursor.at)
      skipType(cursor)
    }
    walk(cursor, () => {}, this.see)
    this.body.copy(this.source, this.copied, cursor.at)
    return this.body.take()
  }
  private readonly see = (op: number, at: number): void => {
    const { numbers, ahead } = this
    ahead.at = at + 1
    switch (op) {
      case Op.CALL:
      case Op.RETURN_CALL:
      case REF_FUNC:
        return this.replace((old) => numbers.functions[old])
      case Op.GLOBAL_GET:
      case Op.GLOBAL_SET:
        return this.replace((old) => numbers.globals[old])
      case Op.CALL_INDIRECT:
      case Op.RETURN_CALL_INDIRECT:
      case CALL_REF:
      case RETURN_CALL_REF:
        return this.replace((old) => old + numbers.types)
      case Op.BLOCK:
      case Op.LOOP:
      case Op.IF:
      case Op.TRY_TABLE:
        return this.blockType()
      case Op.SELECT_TYPED:
        ahead.skip()
        return this.plainType(ahead.at)
      case Op.MISC:
        return this.bulk(ahead.u32())
    }
  }
  private bulk(sub: number): void {
    const { elements, data } = this.numbers
    if (sub === Misc.MEMORY_INIT || sub === Misc.DATA_DROP) return this.replace((old) => old + data)
    if (sub === Misc.TABLE_INIT || sub === Misc.ELEM_DROP)
      return this.replace((old) => old + elements)
  }
  /** Puts another number in the place of the one that comes next. */
  private replace(numberOf: (old: number) => number | undefined): void {
    const from = this.ahead.at
    const now = numberOf(this.ahead.u32())
    if (now === undefined) fail("an instruction that names something that isn't there")
    this.body.copy(this.source, this.copied, from)
    this.body.u32(now)
    this.copied = this.ahead.at
  }
  private blockType(): void {
    const { ahead, source } = this
    const from = ahead.at
    const byte = source[from]!
    if (byte < MORE && byte & ONE_BYTE_TYPE) return this.plainType(from)
    const type = ahead.i32() + this.numbers.types
    this.body.copy(source, this.copied, from)
    this.body.add(i32(type))
    this.copied = ahead.at
  }
  private plainType(at: number): void {
    if (TYPED_REFS.has(this.source[at]!)) fail("a reference to a type of its own")
  }
}
