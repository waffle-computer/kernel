/** These hosts boot just the kernel, without the page's default mounts. */
import { MountKind } from "../../../kernel/page/api/mounts/options.ts"
import { Steps } from "../../../kernel/page/own/files/steps.ts"
import { Mounts } from "../../../kernel/page/own/mounts/mounts.ts"
import type { PageFiles } from "../../../kernel/page/page-files.ts"

export async function mountSharedMemory(files: PageFiles): Promise<void> {
  if (!files.inRust) return
  const steps = new Steps(files)
  const place = "/dev/shm"
  await steps.made(files.inRust.system.openDirectory(steps, place))
  await new Mounts(steps).mount({
    type: MountKind.Memory,
    place,
    isMade: false,
    mode: 0o1777,
    maxBytes: undefined,
  })
}
