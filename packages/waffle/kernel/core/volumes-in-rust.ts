/** Volumes that the page puts into the tree. A Worker's core has the same three calls. */
import type { VolumeCore } from "../core-ts/late/volumes.ts"
import type { PageCore } from "./page.ts"

export class VolumesInRust implements VolumeCore {
  constructor(private readonly core: PageCore) {}

  mount(path: string, mode: number, pages: number, hasOwnRoom = false): number | undefined {
    return this.core.ask((core) => core.mount(path, mode, pages, hasOwnRoom))
  }
  unmount(path: string): number | undefined {
    return this.core.ask((core) => core.unmount(path))
  }
  sweep(): number | undefined {
    return this.core.ask((core) => core.sweep())
  }
}
