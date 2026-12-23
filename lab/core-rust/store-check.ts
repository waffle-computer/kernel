/**
 * Whether the module changes the tables only while its Worker has the lock. The build for tests pauses before each store, and
 * says there which place in the module it is. A test calls `checkStores` before it makes a world, and asks for `strayStores`.
 */
import { Head, LOCK_NUMBER } from "../files/src/shared/layout.ts"
import type { CombinedCalls } from "../combined/calls.ts"
import { addressesOf } from "../../packages/waffle/kernel/core/tables.ts"
import { coreFile } from "./files.ts"
import { watch } from "./version.ts"

interface Site {
  readonly function: string
  readonly kind: string
  readonly op: string
}
/** These may, each for the reason that stands at the function. */
const MAY: ReadonlySet<string> = new Set([
  // The mask of the calling thread, which only it changes.
  "mask",
  // The position in a file that no other process has.
  "read",
  // The count of a wake word, which only ever grows.
  "wake_all",
])
/** What stores without the lock and may not. */
export const strayStores = new Set<string>()

/** The last part of a mangled name, which has its length before it. What the module offers has its plain name. */
const nameOf = (mangled: string): string => mangled.replace(/^_R.*\d([a-z_]+)$/, "$1")
const isStore = ({ kind, op }: Site): boolean => kind === "store" || (kind === "atomic" && !/Load|Fence/.test(op))

export async function checkStores(): Promise<void> {
  const sites = JSON.parse(new TextDecoder().decode(await coreFile("checked/kernel-sites.json"))) as readonly Site[]
  watch.stores = (tables: WebAssembly.Memory, { kernel }: CombinedCalls) => {
    const { at } = kernel
    const words = new Int32Array(tables.buffer)
    const lock = at.base + Head.LOCK
    const { areas } = addressesOf(tables, at) as unknown as Record<string, number>
    return (index, address) => {
      const site = sites[index]!
      // The Worker's own area lies behind the tables.
      if (!isStore(site) || address >= areas! || address >> 2 === lock) return
      const name = nameOf(site.function)
      if ((words[lock]! & LOCK_NUMBER) === kernel.worker + 1 || MAY.has(name)) return
      strayStores.add(`${name} (${site.function}) stores ${address >> 2} without the lock`)
    }
  }
}
