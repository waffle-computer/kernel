/** What the page does before mounting a volume, and on either side of unmounting one. */
import type { HostCalls } from "../../../kernel/core/host-calls.ts"
import { Volumes } from "../core.ts"
import type { World } from "../world.ts"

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
export function volumesFor({ files, kernel }: Pick<World, "files" | "kernel">): Volumes {
  const { core } = kernel
  if (!core) return new Volumes(files)
  return new Volumes(files, {
    mount(path, mode, pages, hasOwnRoom) {
      const answer = core.mount(path, mode, pages, hasOwnRoom)
      if (answer === undefined) throw new Error(`the core did not mount ${path}`)
      return answer
    },
    unmount: (path) => remove(core, path),
    sweep: () => sweep(core),
  })
}
