/** What the page does before mounting a volume, and on either side of unmounting one. */
import type { HostCalls } from "../../../kernel/core/host-calls.ts"
import { Answer } from "../../../kernel/core/shared-numbers.ts"
import {
  FIRST_VOLUME,
  ModeFlag,
  MountField,
  mountRow,
  type MountOptions,
  Volumes,
} from "../core.ts"
import type { World } from "../world.ts"

const DIRECTORY_MODE = 0o755

export function sweep(core: HostCalls): void {
  const answer = core.sweep()
  if (answer !== 0) throw new Error(`sweeping volumes: ${answer}`)
}

export function unmount(core: HostCalls, path: string): number {
  sweep(core)
  const answer = core.tryUnmount(path)
  sweep(core)
  if (answer === Answer.NOT_HERE) throw new Error(`the core did not unmount ${path}`)
  return answer
}

export interface Mounts {
  mount(path: string, options?: MountOptions): number
  unmount(path: string): number
}

/** A mount on a program's Worker. An unsupported operation must not switch implementations. */
export function volumesFor({ files, kernel }: Pick<World, "files" | "kernel">): Mounts {
  const { core } = kernel
  if (!core) return new Volumes(files)
  return {
    mount(path, { pages, computed, outside, mode = DIRECTORY_MODE, hasOwnRoom } = {}) {
      sweep(core)
      const flags = mode | (computed ? ModeFlag.NAMES_COMPUTED : 0) | (outside ? ModeFlag.OUTSIDE : 0)
      const limit = computed || outside ? 0 : (pages ?? files.w[mountRow(FIRST_VOLUME) + MountField.LIMIT]!)
      const answer = core.tryMount(path, flags, limit, hasOwnRoom)
      if (answer === Answer.NOT_HERE) throw new Error(`the core did not mount ${path}`)
      return answer
    },
    unmount: (path) => unmount(core, path),
  }
}
