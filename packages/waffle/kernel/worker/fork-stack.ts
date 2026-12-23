/**
 * Which functions a forking program has on its stack. A forked process goes on in copies of them, and not every copy
 * has to be here: a program may come with one file for the functions that forks usually have, and another for the rest.
 *
 * A program that has unwound for `fork` cannot go on without the copies either. So a missing one has to be found before
 * that, while `fork` can still fail. Only a stack trace shows the stack then. All engines name a Wasm function in it by its
 * number, see "Developer-facing display conventions" in the WebAssembly Web API. No rule holds them to that, so what the
 * program saved is read afterwards too, and that decides.
 */
import { ArenaWalkError, walkArena } from "../../interrupt/arena-walk.ts"
import { ContinuationAbi } from "../../interrupt/continuation-abi.ts"
import { ClosureKind, decodeRewindMap, type RewindMap } from "../../interrupt/rewind-map.ts"

/** The name of every function in a file of copies, so that a trace tells them from the functions of the program. */
export const COPY_NAME = "waffle.copy"
const { copy_export_prefix: COPY, rewind_map_section: MAP_SECTION } = ContinuationAbi.companion
/** Enough for a shell that calls its functions twenty deep. A longer trace counts as unknown. */
const MOST_FRAMES = 400
const WASM_FRAME = /wasm-function\[(.*?)\]/
/** The functions of a program that a trace showed, or `undefined` when it does not show all of them. */
export type Callers = ReadonlySet<number> | undefined

/** Each new instance of a program needs them, and `bash` has more than a thousand. */
const known = new WeakMap<WebAssembly.Module, readonly number[]>()
/** The numbers of the functions that a module has copies of. */
export function copiesIn(companion: WebAssembly.Module): readonly number[] {
  const before = known.get(companion)
  if (before) return before
  const numbers = WebAssembly.Module.exports(companion).flatMap(({ name }) =>
    /^c\d+$/.test(name) ? [Number(name.slice(COPY.length))] : [],
  )
  known.set(companion, numbers)
  return numbers
}

/** The program's functions under this call. `roots` are those that the kernel calls. Every stack ends in one of them. */
export const callersNow = (roots: readonly number[]): Callers => callersIn(traceNow(), roots)
/**
 * The same in a trace. Below the first root there can be another program: this one started while that one was about to wait.
 */
export function callersIn(trace: string, roots: readonly number[]): Callers {
  const callers = new Set<number>()
  for (const line of trace.split("\n")) {
    const number = WASM_FRAME.exec(line)?.[1]
    if (number === undefined || line.includes(COPY_NAME)) continue
    // Some engines give a function's name instead, if it has one.
    if (!/^\d+$/.test(number)) return undefined
    callers.add(Number(number))
    if (roots.includes(Number(number))) return callers
  }
  return undefined
}
function traceNow(): string {
  const limits = Error as { stackTraceLimit?: number }
  const usual = limits.stackTraceLimit
  limits.stackTraceLimit = MOST_FRAMES
  const { stack = "" } = new Error()
  limits.stackTraceLimit = usual
  return stack
}

/** What a program says about its own functions, read when it first forks. */
export class ForkMap {
  private readonly map: RewindMap
  /** The number of the copy for each function that needs one. */
  private readonly copyOf = new Map<number, number>()
  constructor(program: WebAssembly.Module) {
    this.map = decodeRewindMap(
      new Uint8Array(WebAssembly.Module.customSections(program, MAP_SECTION)[0]!),
    )
    this.map.closures.forEach(({ finalFuncIdx, kind }, copy) => {
      if (kind.kind === ClosureKind.Lazy) this.copyOf.set(finalFuncIdx, copy)
    })
  }
  /** Whether each of these functions either needs no copy or has one in `copies`. */
  covers(callers: Callers, copies: ReadonlySet<number>): boolean {
    if (!callers) return false
    for (const caller of callers) {
      const copy = this.copyOf.get(caller)
      if (copy !== undefined && !copies.has(copy)) return false
    }
    return true
  }
  /** The same for a stack that a program has saved at `arena`. False when the program has overwritten that. */
  coversSaved(memory: Uint8Array, arena: number, copies: ReadonlySet<number>): boolean {
    try {
      return walkArena(memory, arena, this.map).lazyOrdinals.every((copy) => copies.has(copy))
    } catch (error) {
      if (error instanceof ArenaWalkError) return false
      throw error
    }
  }
}
