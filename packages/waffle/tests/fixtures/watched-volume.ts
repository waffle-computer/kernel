import { decodePathBytes } from "../../core/path-bytes.js"
import { VfsEngine } from "../../vfs/engine.js"
import { ZoneinfoDriver } from "../../vfs/shared/zoneinfofs.js"
import { TmpfsDriver } from "../../vfs/tmpfs.js"
import type { CallerContext, InodeId, LookupResult } from "../../vfs/types.js"

/** Walks over short links take about 250. No timeout can stop a walk that never ends. */
const LOOKUP_LIMIT = 1_000

/** A root volume that counts lookups, stops a runaway walk and can act between two lookups. */
export class WatchedVolume extends TmpfsDriver {
  lookups = 0
  limit = LOOKUP_LIMIT
  afterLookup: ((name: string) => Promise<void>) | undefined

  override async lookup(
    context: CallerContext,
    directory: InodeId,
    name: Uint8Array,
  ): Promise<LookupResult | undefined> {
    this.lookups += 1
    // Not an errno, so no walk takes it for a missing file.
    if (this.lookups > this.limit) throw new Error("The walk does not end")
    const found = await super.lookup(context, directory, name)
    await this.afterLookup?.(decodePathBytes(name))
    return found
  }

  async lookupsOf(work: () => Promise<unknown>): Promise<number> {
    this.lookups = 0
    await work()
    return this.lookups
  }
}

/** An engine on a watched root volume, serving zone data as a running kernel does. */
export async function watchedEngine() {
  const volume = new WatchedVolume({ volumeId: "root" })
  const engine = new VfsEngine({ timezone: "Asia/Tokyo" })
  await engine.mount({ at: "/", driver: volume })
  engine.serveZoneinfo(() => new ZoneinfoDriver())
  return { volume, engine, root: await engine.openRoot("/") }
}

export type WatchedRoot = Awaited<ReturnType<VfsEngine["openRoot"]>>

/** Links `hop0` to `hop<n>`, each `steps` times `d/../` and then the next, the last to `end`. */
export async function linkChain(
  root: WatchedRoot,
  links: number,
  steps: number,
  end: string,
): Promise<void> {
  for (let hop = 0; hop < links; hop++) {
    const next = hop + 1 < links ? `hop${hop + 1}` : end
    await root.symlink("d/../".repeat(steps) + next, `hop${hop}`)
  }
}
