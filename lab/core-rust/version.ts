/**
 * The Rust module as a version of the five calls for the contract test, which has no programs. Programs get it from
 * `RustCore.beside`, where nothing is between them and the part beside them.
 */
import { narrow } from "../abi/gate.ts"
import type { CombinedCalls } from "../combined/calls.ts"
import { type Caller, type FiveCalls, general, SIGNATURES, type Version } from "../combined/core/five.ts"
import { checkedOf, coreOf } from "./checked.ts"
import { buildOf, Core, MODULES } from "./core.ts"

type Name = keyof typeof SIGNATURES
/** The imports that a program would have, by the names of the contract. */
const IMPORTS = {
  open: ["runtime_fs", "path_open_mode"],
  dup: ["runtime_proc", "fd_dup"],
  close: ["wasi_snapshot_preview1", "fd_close"],
  stat: ["runtime_fs", "path_filestat_ext"],
  mask: ["runtime_proc", "signal_mask"],
} as const satisfies Record<Name, readonly [string, string]>
type Call = (...args: unknown[]) => number
const names = Object.keys(IMPORTS) as Name[]

/** The arguments as a program gives them: whole rights, and those that nobody reads. */
function asProgram(signature: string, args: readonly number[]): readonly unknown[] {
  let next = 0
  return Array.from(signature, (type) => {
    if (type === "x") return 0n
    const value = args[next++]!
    return type === "n" ? BigInt(value >>> 0) : value
  })
}
/** From the server in a browser, and from the disk in Bun. */
const bytesOf = async (path: string): Promise<BufferSource> =>
  typeof location === "undefined" ? Bun.file(`${import.meta.dir}/out/${path}`).bytes() : (await fetch(`/core/${path}`)).arrayBuffer()

export interface RustVersion extends Version {
  /** Calls that were answered without JavaScript since the start, in the build for tests. */
  taken(): number
}
export function rustVersion(core: Core): RustVersion {
  let modules: readonly WebAssembly.Module[] = []
  const counters: WebAssembly.Global<"i32">[] = []
  return {
    name: core,
    async load() {
      modules = await Promise.all(MODULES.map(async (name) => WebAssembly.compile(await bytesOf(`${buildOf(core)}/${name}.wasm`))))
    },
    taken: () => counters.reduce((sum, { value }) => sum + value, 0),
    start(calls: CombinedCalls, step?: () => void) {
      const [kernel, bridge] = modules as [WebAssembly.Module, WebAssembly.Module]
      const rust = coreOf({ kernel, bridge, tables: calls.kernel.memory }, calls.kernel.worker)
      const checked = checkedOf(rust)
      if (checked) {
        checked.steps.on = step
        counters.push(checked.taken)
      }
      const slow = general.start(calls, step)
      return (caller: Caller): FiveCalls => {
        const others = slow(caller)
        const imports: Record<string, Record<string, WebAssembly.ImportValue>> = { runtime_fs: {}, runtime_proc: {}, wasi_snapshot_preview1: {} }
        for (const name of names) imports[IMPORTS[name][0]]![IMPORTS[name][1]] = narrow(SIGNATURES[name], others[name] as WebAssembly.ImportValue)
        const beside = rust.beside(caller.guest.memory, imports)
        const through = (name: Name): Call => {
          const call = imports[IMPORTS[name][0]]![IMPORTS[name][1]] as unknown as Call
          return (...args) => {
            beside.enter(caller.seat.proc.slot)
            return call(...asProgram(SIGNATURES[name], args as number[]))
          }
        }
        return Object.fromEntries(names.map((name) => [name, through(name)])) as unknown as FiveCalls
      }
    },
  }
}
export const rust = rustVersion(Core.RUST)
export const rustChecked = rustVersion(Core.CHECKED)
