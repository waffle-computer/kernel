import type { Kernel } from "../core.ts"

/** Other files than those of `pipe` that are ends of pipes. */
interface Holder {
  /** Counts what each pipe has of them. */
  countEnds(readers: Int32Array, writers: Int32Array): void
}
const known = new WeakMap<Kernel, Holder[]>()
/**
 * Whoever checks the tables of `kernel` asks this one too, beside those that it knows already. `terminals/install.ts` counts all of
 * them itself. Loaded later it takes the place of what is here, and loaded before it nothing is left to add.
 */
export function alsoCount(kernel: Kernel, holder: Holder): void {
  const holders = known.get(kernel)
  if (holders) {
    holders.push(holder)
    return
  }
  if (kernel.onAudit) return
  const all = [holder]
  known.set(kernel, all)
  kernel.onAudit = (readers, writers) => {
    for (const each of all) each.countEnds(readers, writers)
  }
}
