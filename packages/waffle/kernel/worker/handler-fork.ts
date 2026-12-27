/**
 * `fork` in a signal handler. The kernel calls a handler while the program is in the middle of something, and a program
 * saves its stack only down to the function that the kernel has called. So what it saves here is the handler's part. The
 * parent still has the rest. The child gets the handler's part in an instance of its own and nothing below it, because no
 * engine lets anybody copy the stack of a running program. It can do all that a handler can, but not leave it.
 *
 * In a program, a function around `_start` ends the saving and begins the restoring. None is around its handlers, so
 * this does the same from outside. Only the globals take another way: straight from one instance to the other.
 */
import { ContinuationAbi } from "../../interrupt/continuation-abi.ts"
import { NumericTypeSlot, type RewindMap } from "../../interrupt/rewind-map.ts"
import { direct, type Image, Mode } from "./program.ts"

const { exports: names, header } = ContinuationAbi
type Access = (...values: (number | bigint)[]) => number | bigint
/** How a program lets others read and write its globals, in the order of `RewindMap.accessors`. One of 128 bits is read in two halves. */
const ACCESS = [
  { reads: [names.get_i32], write: names.set_i32 },
  { reads: [names.get_i64], write: names.set_i64 },
  { reads: [names.get_f32], write: names.set_f32 },
  { reads: [names.get_f64], write: names.set_f64 },
  { reads: [names.get_v128_lo, names.get_v128_hi], write: names.set_v128 },
] as const
const accessOf = ({ exports }: Image, name: string): Access =>
  (exports as unknown as Record<string, Access>)[name]!

/**
 * What the program was doing with its stack when its handler came back. One that cannot fork is not asked: a user can make
 * such a program, and nothing would end a function of it that the kernel calls.
 */
export const modeOf = ({ program, exports }: Image): number =>
  program.fork ? direct(() => exports.__wafflify_state!()) : Mode.NORMAL

/** Ends the saving of a handler's stack. Answers where it is. */
export const endSaving = (image: Image, map: RewindMap): number =>
  direct(() => {
    const { exports, place } = image
    const { getGlobals, setGlobals } = map.accessors[NumericTypeSlot.I32]
    const read = (global: number): number => exports.__wafflify_get_i32!(getGlobals.indexOf(global))
    const arena = exports.__wafflify_arena!() >>> 0
    place.guest.follow()
    const { view } = place.guest
    view.setUint32(arena + header.top, read(map.topGlobal), true)
    view.setUint32(arena + header.top_chunk_base, read(map.chunkGlobal), true)
    exports.__wafflify_set_i32!(Mode.CAPTURED, setGlobals.indexOf(map.modeGlobal))
    return arena
  })

/** Gives the instance of a child the globals of its parent, as they were at the `fork`. */
export const copyGlobals = (from: Image, image: Image, map: RewindMap): void =>
  direct(() => {
    for (const { index } of map.savedGlobals) copyGlobal(from, image, map, index)
  })
function copyGlobal(from: Image, image: Image, map: RewindMap, global: number): void {
  const type = map.accessors.findIndex(({ setGlobals }) => setGlobals.includes(global))
  const { getGlobals, setGlobals } = map.accessors[type]!
  const { reads, write } = ACCESS[type]!
  const values = reads.map((read) => accessOf(from, read)(getGlobals.indexOf(global)))
  const to: ReturnType<Access>[] = [setGlobals.indexOf(global)]
  accessOf(image, write)(...(type === NumericTypeSlot.V128 ? to.concat(values) : values.concat(to)))
}

/** The function that goes on where the handler in `image` has called `fork`. Its stack is saved at `arena`. */
export function goOnInHandler(image: Image, map: RewindMap, arena: number): unknown {
  const { exports } = image
  const number = Number(exports.__waffle_signal_dispatch!.name)
  direct(() => exports.__wafflify_rewind!(arena))
  return exports.__wafflify_copies!.get(
    map.closures.findIndex(({ finalFuncIdx }) => finalFuncIdx === number),
  )
}
