/** These hosts boot just the kernel, without the page's default mounts. */
import { Volumes } from "../../../kernel/core.ts"
import { AsRoot } from "../../../kernel/page/own/as-root.ts"
import type { PageFiles } from "../../../kernel/page/page-files.ts"

export async function mountSharedMemory(files: PageFiles): Promise<void> {
  if (!files.inRust) return
  const root = new AsRoot(files)
  const path = "/dev/shm"
  const volumes = new Volumes(files, files.inRust.volumes)
  await root.act(path, () => files.giveDir(path))
  await root.act(path, () => volumes.mount(path, { mode: 0o1777 }))
}
