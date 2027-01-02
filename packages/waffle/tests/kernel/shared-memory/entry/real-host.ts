/** A Worker's own host with the entry of `mappedWorker`, which takes every program that has a shared memory for one that maps files. */
import { type MappedWorker, mappedWorker } from "../../../../kernel/mapped.ts"
import type { Seat } from "../../../../kernel/abi/placement.ts"
import type { ProgramEntry } from "../../../../kernel/shared-memory/entry/program-entry.ts"
import { PAGE_OWNER } from "../../../../kernel/tables/layout.ts"
import { Spread } from "../../../../kernel/worker/options.ts"
import type { SuspendHost } from "../../../../kernel/worker/suspend-host.ts"
import type { Task } from "../../../../kernel/worker/task/task.ts"
import { bootReleased } from "../../check.ts"
import { besideHost } from "../../scene.ts"
import { bind } from "../fixture.ts"
import { MappedFiles } from "../lifetime/files.ts"

const MAP = { module: "runtime_fs", name: "mmap_shared" }

interface Around {
  readonly load?: () => Promise<typeof bind>
  /** Sees the entry of each instance before its program does. */
  readonly watch?: (entry: ProgramEntry, seat: Seat<Task>) => void
}
/** The host, and what maps files behind its programs. */
export async function bootMapped(
  Host: typeof SuspendHost,
  { load = async () => bind, watch }: Around = {},
): Promise<{ readonly host: SuspendHost; readonly files: MappedFiles }> {
  let files!: MappedFiles
  const mappings = (worker: ConstructorParameters<typeof MappedFiles>[0]): MappedWorker => {
    files = new MappedFiles(worker)
    const made = mappedWorker(worker.core!, worker, load)
    const { programs } = made
    return {
      ...made,
      selects: ({ shared }) => shared,
      programs: {
        ...programs,
        enter: ({ wanted, memory }, ...given) => {
          const entry = programs.enter({ wanted: wanted.concat(MAP), memory }, ...given)
          if (entry) watch?.(entry, given[0])
          return entry
        },
      },
    }
  }
  const host = await bootReleased({ spread: Spread.NONE, Host, mappings })
  const page = await besideHost(host, PAGE_OWNER)
  page.kernel.mutex.mayPark = false
  files.joinPage(page.kernel.core)
  return { host, files }
}
