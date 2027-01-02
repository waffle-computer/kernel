/** Programs that wake with the instruction, which the kernel has made a call through their table. */
import { wrapped } from "../../../../kernel/abi/gate.ts"
import { causeOf, Jspi } from "../../../../kernel/abi/placement.ts"
import { RESET, SIZE_CALLS, SizeCall } from "../../../../kernel/worker/first-memory.ts"
import { prepare } from "../../../../kernel/worker/prepare/prepare.ts"
import { throughTable } from "../../../../kernel/worker/prepare/added-functions.ts"
import {
  type Image,
  instantiate,
  makeForkable,
  type Place,
  Program,
} from "../../../../kernel/worker/program.ts"
import { get, I32, Kind, Op } from "../../../../kernel/worker/wasm-code.ts"
import { build, type Func } from "../../worker/module.ts"

export type Wake = (address: number, count: number) => Promise<number>
interface SharedPages {
  readonly memory: WebAssembly.Memory
  readonly words: Int32Array
  readonly most: number
}
const [WAKES, NOTIFY, WORD_ALIGNED] = ["wakes", 0, 2]
/** In front of each address that these get, so that the offset of the instruction counts too. */
const OFFSET = 16
const inFront = (): number[] => get(0).concat(Op.I32_CONST, OFFSET, Op.I32_SUB)
const TYPE = { params: [I32, I32], results: [I32] }

/** A program with that instruction, made as the kernel makes each one. Its instance is in `place`. */
export function wakingProgram(place: Place, { memory, words, most }: SharedPages): Image {
  const code = inFront().concat(get(1), Op.ATOMIC, NOTIFY, WORD_ALIGNED, OFFSET)
  const source = build({
    shared: true,
    memoryExport: "",
    functions: [{ ...TYPE, code, export: WAKES }],
  })
  const program = new Program("wakes", 1)
  program.shared = true
  program.module = new WebAssembly.Module(prepare(source).bytes)
  return instantiate(program, place, undefined, {
    number: 1,
    memory,
    most,
    size: { value: words[0]! },
    sizeAt: { words, at: 0 },
    makeOn: (make) => make(),
    grow(pages) {
      const had = memory.grow(pages)
      words[0]! += pages
      return had
    },
  })
}
/** The same function in a module with copies, in which a forked process goes on. */
function copiesOf(image: Image): WebAssembly.Exports {
  const reset: Func = { code: [], export: RESET }
  // Only for its type.
  const ofWake: Func = { params: [I32, I32, I32], results: [I32], code: get(0) }
  const typeOfWake = 1
  const code = inFront().concat(
    get(1),
    Op.I32_CONST,
    OFFSET,
    throughTable(SizeCall.WAKE, typeOfWake, 0),
  )
  const companion = new WebAssembly.Module(
    build({
      shared: true,
      memoryExport: "",
      table: SizeCall.WAKE + 1,
      functions: [reset, ofWake, { ...TYPE, code, export: WAKES }],
      exports: [[SIZE_CALLS, Kind.TABLE, 0]],
    }),
  )
  let copies: WebAssembly.Exports | undefined
  const makeOn = <T>(make: () => T): T => {
    const made = make()
    if (made instanceof WebAssembly.Instance) copies = made.exports
    return made
  }
  image.program.companions = [companion]
  makeForkable({ ...image, makeOn })
  return copies!
}
/** Wakes as the program does, and with `isForked` as its copies do. */
export function wakeOf(image: Image, isForked = false): Wake {
  const { seat } = image.place
  const wakes = (isForked ? copiesOf(image) : image.exports) as unknown as Record<
    string,
    WebAssembly.ImportValue
  >
  const run = Jspi.promising(wrapped("ii", wakes[WAKES]!, seat.broken))
  return async (address, count) => {
    try {
      return await (run as (...args: unknown[]) => Promise<number>)(address, count)
    } catch (error) {
      throw causeOf(seat, error)
    }
  }
}
