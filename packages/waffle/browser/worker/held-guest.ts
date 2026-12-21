import { ENOMEM } from "../../core/control/errno.js"
import { WasmJsKind } from "../../memory/wasm-format.js"
import { isFailedAllocation, isStackExhaustion, wasmModuleImports } from "../../proc/intrinsics.js"

type Import = (...args: unknown[]) => unknown

/** One function import of the held instance: what the guest calls, and where the call goes. */
interface LateImport {
  readonly module: string
  readonly name: string
  readonly entry: Import
  bind(target: Import): void
}

interface HeldGuest {
  readonly instance: WebAssembly.Instance
  readonly imports: readonly LateImport[]
}

let held: HeldGuest | undefined

/** Each import goes to its own target, which costs a call one jump instead of a lookup by name. */
function lateImport(module: string, name: string, unbound: Import): LateImport {
  let target: Import = unbound
  return {
    module,
    name,
    entry: (...args) => target(...args),
    bind: (real) => {
      target = real
    },
  }
}

/**
 * Instantiate `module` before the process it belongs to is known, so that this Worker has its
 * memory. Returns 0, or `ENOMEM` if the browser has none left. Any other failure is left to the
 * start itself, which reports it as it always has. So is a program that already called its host.
 */
export function holdGuest(module: WebAssembly.Module): number {
  const needs = wasmModuleImports(module)
  if (needs.some(({ kind }) => kind !== WasmJsKind.Function)) return 0
  // A program can catch the error, so its instance can exist all the same.
  let calledEarly = false
  const unbound = () => {
    calledEarly = true
    throw new Error("the program called its host before it started")
  }
  const late = needs.map((need) => lateImport(need.module, need.name, unbound))
  const imports: WebAssembly.Imports = Object.create(null)
  for (const each of late) (imports[each.module] ??= Object.create(null))[each.name] = each.entry
  try {
    const instance = new WebAssembly.Instance(module, imports)
    if (!calledEarly) held = { instance, imports: late }
    return 0
  } catch (error) {
    if (isStackExhaustion(error)) return 0
    return isFailedAllocation(error) ? ENOMEM : 0
  }
}

/**
 * The held instance with its imports connected, if there is one. One that asks for an import the
 * runtime doesn't have is dropped, so the engine can refuse it with its own message.
 */
export function enterHeldGuest(imports: WebAssembly.Imports): WebAssembly.Instance | undefined {
  const guest = held
  held = undefined
  if (!guest) return undefined
  for (let i = 0; i < guest.imports.length; i++) {
    const late = guest.imports[i]!
    const real = imports[late.module]?.[late.name]
    if (typeof real !== "function") return undefined
    late.bind(real as Import)
  }
  return guest.instance
}

/** Drop any preloaded held instance when a Worker unwinds cleanly for in-place reuse. */
export function clearHeldGuest(): void {
  held = undefined
}
