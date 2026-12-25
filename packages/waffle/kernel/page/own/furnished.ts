/** The page's side of a system that has started. A page loads it, with all that it needs, only when a runtime starts. */
import { WatchesInRust } from "../../core.ts"
import type { Life, Machine, Started } from "../api/page.ts"
import { PageWatches } from "../page-watch.ts"
import { unlessAborted } from "../../late/aborts.ts"
import { layOut } from "./mounts/layout.ts"
import { Mounts } from "./mounts/mounts.ts"
import { StartSteps } from "./mounts/start-steps.ts"
import { Notices } from "./notices.ts"
import { PageProcess } from "./process.ts"
import { PageStore } from "./store.ts"

/** The page becomes a process of the system. Whoever asks for this ends the system when it fails. */
export async function furnished(
  machine: Machine,
  life: Life,
  onError: (error: unknown) => void,
): Promise<Started> {
  const { core, kernel, files, image, watches } = machine
  const { plan, signal } = life
  const store = new PageStore(files)
  const steps = new StartSteps(files, signal)
  const mounts = new Mounts(steps, plan.mounts.budgetBytes)
  // Nobody has to hear of what the end of the runtime cuts short.
  const onMissing = (error: unknown): void => {
    if (!signal.aborted) onError(error)
  }
  // Before the page's process, so that nobody has anything open yet.
  await unlessAborted(layOut({ steps, mounts }, plan.mounts, onMissing), signal)
  const notices = new Notices(kernel.words)
  try {
    const opening = PageProcess.open(kernel, files, image, notices, life, core)
    const process = await unlessAborted(opening, signal)
    const { rootMode } = plan.mounts
    // The page's process has the root open by now, so it may be one that nobody can list.
    if (rootMode !== undefined) await unlessAborted(store.tree.chmod("/", rootMode), signal)
    let opened: PageWatches | undefined
    const openWatches = (): PageWatches =>
      (opened ??= new PageWatches(kernel, files, watches()!, core && new WatchesInRust(core)))
    const tellWatchers = async (): Promise<void> => opened?.flush()
    return { ...machine, mounts, notices, process, store, openWatches, tellWatchers }
  } catch (error) {
    notices.stop()
    throw error
  }
}
