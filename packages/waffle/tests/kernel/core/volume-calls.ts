/** What the page does before mounting a volume, and on either side of unmounting one. */
import { selectedCore } from "../host-reply.ts"
import type { HostCalls } from "../../../kernel/core/host-calls.ts"
import { FIRST_VOLUME, ModeFlag, MountField, MountState } from "../../../kernel/tables/store.ts"
import {
  type MountOptions,
  mountRow,
  volumeIn,
  volumesOf,
} from "../../../kernel/tables/mounts.ts"
import type { WorkerCalls } from "../../../kernel/worker/task/binding.ts"

export function sweep(core: HostCalls): number {
  const answer = core.sweep()
  if (answer !== 0) throw new Error(`sweeping volumes: ${answer}`)
  return answer
}

function remove(core: HostCalls, path: string): number {
  const answer = core.unmount(path)
  if (answer === undefined) throw new Error(`the core did not unmount ${path}`)
  return answer
}

export function unmount(core: HostCalls, path: string): number {
  sweep(core)
  const answer = remove(core, path)
  sweep(core)
  return answer
}

/** Keep the host's mount options and sweep order, but insist that the selected core answers. */
export function volumesFor({ files, kernel }: Owner): Mounts {
  const core = selectedCore(kernel)
  return {
    mount(path, { pages, mode = 0o755, computed, outside, hasOwnRoom } = {}) {
      sweep(core)
      const limit =
        computed || outside ? 0 : (pages ?? files.w[mountRow(FIRST_VOLUME) + MountField.LIMIT]!)
      const flags =
        mode | (computed ? ModeFlag.NAMES_COMPUTED : 0) | (outside ? ModeFlag.OUTSIDE : 0)
      const answer = core.mount(path, flags, limit, hasOwnRoom)
      if (answer === undefined) throw new Error(`the core did not mount ${path}`)
      return answer
    },
    unmount: (path) => unmount(core, path),
  }
}

type Owner = Pick<WorkerCalls, "files" | "kernel">
/** Each answers the number of the volume or 0, or a negative errno. */
export interface Mounts {
  mount(path: string, options?: MountOptions): number
  unmount(path: string): number
}

/** A fixture that needs a volume to appear or disappear before the next step. */
export function requiredVolumes(world: Owner): Mounts {
  const volumes = volumesFor(world)
  const { w } = world.files
  const state = (volume: number) => w[mountRow(volume) + MountField.STATE]
  return {
    mount(path, options) {
      const before = volumesOf(w)
      const volume = volumes.mount(path, options)
      if (volume <= FIRST_VOLUME || before.includes(volume) || state(volume) !== MountState.MOUNTED)
        throw new Error(`no new volume at ${path}: ${volume}`)
      const root = w[mountRow(volume) + MountField.ROOT]!
      if (root <= 0 || volumeIn(w, world.files.at, root) !== volume)
        throw new Error(`the root of volume ${volume} at ${path} is in a different volume`)
      return volume
    },
    unmount(path) {
      const before = volumesOf(w).filter((id) => state(id) === MountState.MOUNTED)
      const answer = volumes.unmount(path)
      const freed = before.filter((id) => state(id) === MountState.FREE)
      if (answer !== 0 || freed.length !== 1)
        throw new Error(`unmount ${path} returned ${answer} and freed ${freed.length} volumes`)
      return answer
    },
  }
}
