/** Who brings the files under `LATER`, as the case at hand wants it. */
import type { Supplier } from "../late/pending.ts"
import { LATER, LOADED, Loader } from "./cases.ts"

const SLOW_MS = 300
type Put = (path: string, bytes: Uint8Array) => Promise<unknown>

export class Later implements Supplier {
  names: Readonly<Record<string, Loader>> = {}
  constructor(private readonly put: Put) {}

  async name(path: string): Promise<void> {
    const loader = this.names[path.slice(LATER.length + 1)] ?? Loader.HasNone
    if (loader === Loader.HasNone) return
    if (loader === Loader.NeverAnswers) return new Promise(() => {})
    if (loader === Loader.WritesSlowly) await new Promise((resolve) => setTimeout(resolve, SLOW_MS))
    if (loader !== Loader.Fails) await this.put(path, new TextEncoder().encode(LOADED))
    if (loader === Loader.Fails || loader === Loader.WritesAndFails) throw new Error("the loader fails, says the test")
  }
}
