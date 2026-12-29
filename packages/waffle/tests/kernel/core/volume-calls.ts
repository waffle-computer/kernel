/** What the page does before mounting a volume, and on either side of unmounting one. */
import type { RustCore } from "../core.ts"

export function sweep(core: RustCore): void {
  const answer = core.sweep()
  if (answer !== 0) throw new Error(`sweeping volumes: ${answer}`)
}

export function unmount(core: RustCore, path: string): number {
  sweep(core)
  const answer = core.tryUnmount(path)
  sweep(core)
  return answer
}
