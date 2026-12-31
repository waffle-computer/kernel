/** What a Worker gives to its programs for the files that they or others have mapped. */
import type { Placement } from "./abi/placement.ts"
import { EINTR, Signal } from "./abi/wire.ts"
import type { RustCore } from "./core.ts"
import { M, MEMORY_BASE } from "./tables/layout.ts"
import { type Task } from "./worker/task/task.ts"
import { workerBuffers } from "./shared-memory/delivery/worker.ts"
import { exchangeLoader } from "./shared-memory/exchange/loader.ts"
import { FileImports } from "./shared-memory/files/imports.ts"
import { publishFor } from "./shared-memory/files/publish.ts"
import { workerFiles } from "./shared-memory/files/worker.ts"
import type { MappedThreads } from "./shared-memory/lifetime/contract.ts"
import type { Image } from "./worker/program.ts"
import { Change, Publication } from "./shared-memory/publication.ts"
import { mappedStorage } from "./shared-memory/sweep/worker.ts"
import { Ending, ThreadEnded } from "./shared-memory/turns/steps.ts"
import { ThreadTurns, threadsIn } from "./shared-memory/turns/thread.ts"
import { MappingCalls } from "./shared-memory/calls.ts"
import { locked } from "./shared-memory/work/waiting.ts"
import type { WaitingKernel } from "./shared-memory/work/contract.ts"
import { mappingWork } from "./shared-memory/work/work.ts"
import type { EntryHost, MappedPrograms } from "./shared-memory/entry/contract.ts"
import { ProgramEntry } from "./shared-memory/entry/program-entry.ts"
import { mapsFiles } from "./shared-memory/entry/selected.ts"
import { tryStack } from "./shared-memory/entry/stack.ts"
import { busyOver } from "./shared-memory/entry/waiting.ts"

/** Of the list that `M.Maps` begins. */
const NONE_MAPPED = 0
const mapsOf = (memory: number): number => MEMORY_BASE + memory * M.WORDS + M.Maps
/** No word lies in two parts, so the smallest one that a program can wait for finds the same as a longer one. */
const WORD = 4

/** One for each Worker with the Rust core. Its host begins and ends the turns of a thread, and `programs` is for each new instance. */
export interface MappedWorker extends MappedThreads<Image> {
  readonly programs: MappedPrograms
}
interface Worker {
  readonly kernel: EntryHost["kernel"] & WaitingKernel
  beforeMapping(p: Task): number
}

/** What no exchange can answer with a signal of its own belongs to whoever has called it. */
function signalOf(error: unknown): number | undefined {
  if (!(error instanceof ThreadEnded)) return undefined
  return error.reason === Ending.ReadOnly ? Signal.SEGV : Signal.KILL
}

export function mappedWorker(
  core: RustCore,
  worker: Worker,
  load = exchangeLoader(),
): MappedWorker {
  const { kernel } = worker
  const buffers = workerBuffers(core)
  const storage = mappedStorage(core)
  const calls = new MappingCalls(core)
  const parts = workerFiles(core, publishFor(core))
  const host: EntryHost = {
    kernel,
    buffers,
    load,
    signalOf,
    beforeMapping: (p) => worker.beforeMapping(p),
    caller: (slot) => core.caller(slot),
    partAt(caller, address) {
      const id = locked(core, () => calls.call("mapping_find", caller, address, WORD))
      if (id === -EINTR) throw new ThreadEnded(Ending.Torn)
      return id > 0 ? calls.map().part : 0
    },
    hasMaps: (memory) => Atomics.load(kernel.words, mapsOf(memory)) !== NONE_MAPPED,
    maps: {
      tables: core.modules.tables,
      at: (memory) => mapsOf(memory) * Int32Array.BYTES_PER_ELEMENT,
    },
    turns: ({ memory, ...options }) =>
      new ThreadTurns({
        ...options,
        core,
        inside: threadsIn(kernel.words, memory),
        hold: (part, buffer, brings) =>
          new Publication(core, options.caller, part, buffer, brings, Change.Program),
      }),
  }
  const programs: MappedPrograms = {
    enter: ({ wanted, memory }, ...given) =>
      mapsFiles(wanted, memory.buffer instanceof SharedArrayBuffer)
        ? new ProgramEntry(host, ...given)
        : undefined,
    files: () => new FileImports(parts),
    work: (seat, placement, entry) => {
      const staying: Pick<Placement<Task>, "blocking" | "renew"> = {
        blocking: (at, spec) => placement.blocking(at, entry.staying(spec)),
        renew: (at) => placement.renew(at),
      }
      const thread = () => entry.working()
      return mappingWork(seat, staying, { core, kernel, buffers, storage, thread, tryStack })
    },
  }
  return {
    programs,
    selects: ({ wanted, shared }) => mapsFiles(wanted, shared),
    async make({ place }, proc) {
      const thread = place.entry!.begin(proc)
      await place.entry!.readyToFill()
      return thread
    },
    busyOver: async (part, holder) => void (await busyOver(kernel.words, part, holder)),
    sweep: () => storage.sweep(),
  }
}
