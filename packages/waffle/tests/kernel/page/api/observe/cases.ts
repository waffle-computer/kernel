/** The count of shared memory in a real browser, where Workers make it and the browser says when they are gone. */
import { kernelLayout } from "../../../../../kernel/core.ts"
import { installPrograms } from "../../../../../kernel/page/api/catalog.ts"
import { reservedFor } from "../../../../../kernel/worker/settled.ts"
import { MOST_PAGES } from "../../../../../kernel/worker/shared-images.ts"
import {
  bytes,
  declareSharedMemoryPlatform,
  pages,
  type SharedMemoryDeclaration,
} from "../../../../../memory/platform.ts"
import {
  GroupPlan,
  type ProcessPlan,
  SharedMemoryAdmissionError,
} from "../../../../../memory/reservations.ts"
import { prepared } from "../catalog/cases.ts"
import { type PageCase, Place, sleep } from "../case.ts"

const LOOKS = 500
const LOOK_MS = 10
const PAGE_BYTES = 65536
/** Of every program with threads. In WebKit there is a page more for each Worker. */
export const THREADS_BYTES = reservedFor(MOST_PAGES) * PAGE_BYTES
const THREADS: ProcessPlan = {
  pid: 1,
  executable: "/usr/bin/counting-threads",
  guest: {
    kind: "declared",
    memories: [
      { kind: "shared", initialPages: pages(1), maximumPages: pages(512), origin: "imported" },
    ],
  },
  group: GroupPlan.NONE,
  connection: true,
  controls: true,
}
/** Whether the memory in which the kernel keeps its state and its files is counted. A core in Rust has something of its own behind them. */
function countsTables({ runtime }: Place): boolean {
  const { base, bytes: more } = kernelLayout()
  const size = base * Int32Array.BYTES_PER_ELEMENT + more
  return runtime.sharedMemory.snapshot().holders.some(({ declaredBytes }) => declaredBytes >= size)
}
const reserved = ({ runtime }: Place): number => runtime.sharedMemory.snapshot().reservedBytes
/** The page hears of a new memory by a message, which can come after the end of the program. */
async function reaches(place: Place, wanted: number): Promise<boolean> {
  for (let look = 0; look < LOOKS && reserved(place) !== wanted; look++) await sleep(LOOK_MS)
  return reserved(place) === wanted
}
async function runThreads({ runtime }: Place): Promise<number | null | undefined> {
  await installPrograms(runtime, [await prepared("counting-threads")])
  return (await runtime.run("/usr/bin/counting-threads")).exit?.status
}
const atMost = (budget: number): SharedMemoryDeclaration =>
  declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(budget),
    counts: { fixedBuffer: true, sharedMemory: true, privateMemory: false },
  })
/** What a system without programs has. Its runtime is over then, and nothing counts any more. */
async function emptySystem(place: Place): Promise<number> {
  await place.runtime.filesystem.ready()
  const size = reserved(place)
  await place.runtime.dispose()
  if (!(await reaches(place, 0))) throw new Error(`${reserved(place)} bytes are left`)
  return size
}

export const observeCases: readonly PageCase[] = [
  {
    name: "the system counts, a program with threads adds its memory once, and nothing is left",
    right: { hasTables: true, first: [0, true], second: [0, true], left: 0 },
    async got(place) {
      const { runtime } = place
      await runtime.filesystem.ready()
      const hasTables = countsTables(place)
      const before = reserved(place)
      const wanted = before + THREADS_BYTES
      const first = [await runThreads(place), await reaches(place, wanted)]
      const again = await runtime.run("/usr/bin/counting-threads")
      const second = [again.exit?.status, await reaches(place, wanted)]
      await runtime.dispose()
      await reaches(place, 0)
      return { hasTables, first, second, left: reserved(place) }
    },
  },
  {
    name: "a page with a limit hears what still fits",
    right: { before: "admitted", room: true, after: "refused", left: 0 },
    async got(place) {
      const limit = (await emptySystem(place)) + THREADS_BYTES
      const own = new Place({ sharedMemory: atMost(limit) })
      const { sharedMemory, filesystem } = own.runtime
      try {
        await filesystem.ready()
        const before = sharedMemory.check(THREADS).kind
        await runThreads(own)
        const room = await reaches(own, limit)
        const { availableBytes } = sharedMemory.snapshot()
        return { before, room, after: sharedMemory.check(THREADS).kind, left: availableBytes }
      } finally {
        await own.runtime.dispose()
      }
    },
  },
  {
    name: "a system that is too large for the limit doesn't start, and says why",
    right: { isRefused: true, kind: "budget", stages: ["opening", "failed"], left: true },
    async got(place) {
      const sharedMemory = atMost((await emptySystem(place)) - 1)
      const stages: string[] = []
      const own = new Place({ sharedMemory, onStartupStage: (stage) => void stages.push(stage) })
      const error = await own.runtime.filesystem.ready().catch((reason: unknown) => reason)
      await own.runtime.dispose()
      const isRefused = error instanceof SharedMemoryAdmissionError
      const kind = isRefused ? error.refusal.kind : String(error)
      return { isRefused, kind, stages, left: await reaches(own, 0) }
    },
  },
]
