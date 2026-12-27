/** The count of shared memory in a real browser, where Workers make it and the browser says when they are gone. */
import { kernelLayout } from "../../../../../kernel/core.ts"
import { installPrograms } from "../../../../../kernel/page/api/catalog.ts"
import { reservedFor } from "../../../../../kernel/worker/settled.ts"
import { PROGRAM_MAX_MEMORY_PAGES } from "../../../../../memory/shared-memory-limits.ts"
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
import { ENV, type PageCase, Place, sleep, textOf } from "../case.ts"

const LOOKS = 500
const LOOK_MS = 10
const PAGE_BYTES = 65536
/** Of every program with threads. In WebKit there is a page more for each Worker. */
export const THREADS_BYTES = reservedFor(PROGRAM_MAX_MEMORY_PAGES) * PAGE_BYTES
/** Of `large-threads`, which may have 1 GiB, and what it needs at least. */
const LARGE_BYTES = reservedFor(16384) * PAGE_BYTES
const LARGE_FIRST_BYTES = reservedFor(8192) * PAGE_BYTES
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
/** The status of the program, or the error with which it does not start. */
async function runThreads(
  { runtime }: Place,
  name = "counting-threads",
): Promise<number | string | null | undefined> {
  await installPrograms(runtime, [await prepared(name)])
  const { exit } = await runtime.run(`/usr/bin/${name}`)
  return exit?.kind === "start-failed" ? exit.error : exit?.status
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
/** Whether `large-threads` runs on a page with so much room beside its `empty` system, and then nothing is left. */
async function fillsRoom(empty: number, room: number): Promise<readonly unknown[]> {
  const own = new Place({ sharedMemory: atMost(empty + room) })
  try {
    await own.runtime.filesystem.ready()
    return [await runThreads(own, "large-threads"), await reaches(own, empty + room)]
  } finally {
    await own.runtime.dispose()
    await reaches(own, 0)
  }
}
/** How `forking-threads` ends and what it says on a page with room for so many memories of programs with threads. */
async function forks(place: Place, memories: number, args: readonly string[]) {
  const limit = (await emptySystem(place)) + memories * THREADS_BYTES
  const own = new Place({ sharedMemory: atMost(limit) })
  try {
    await own.runtime.filesystem.ready()
    await installPrograms(own.runtime, [await prepared("forking-threads")])
    const run = await own.runtime.run("/usr/bin/forking-threads", args, { env: ENV })
    const lines = textOf(run.stdout.bytes).trim().split("\n")
    return [run.exit?.status, ...lines]
  } finally {
    await own.runtime.dispose()
    await reaches(own, 0)
  }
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
    name: "a program that begins with more than the limit has room for is refused, and others run",
    right: { large: "ENOMEM", made: false, small: [0, true] },
    async got(place) {
      const limit = (await emptySystem(place)) + THREADS_BYTES
      const own = new Place({ sharedMemory: atMost(limit) })
      try {
        await own.runtime.filesystem.ready()
        const before = reserved(own)
        const large = await runThreads(own, "large-threads")
        const made = reserved(own) !== before
        return { large, made, small: [await runThreads(own), await reaches(own, limit)] }
      } finally {
        await own.runtime.dispose()
      }
    },
  },
  {
    name: "a program that begins with more than others counts with all that it may have, or with less",
    right: { all: [0, true], first: [0, true] },
    async got(place) {
      const empty = await emptySystem(place)
      return {
        all: await fillsRoom(empty, LARGE_BYTES),
        first: await fillsRoom(empty, LARGE_FIRST_BYTES),
      }
    },
  },
  {
    name: "a program with threads hears that there is no memory for a fork, and can start others all the same",
    right: [
      0,
      "waits: 0, then ENOMEM",
      "starts: 0, then ENOMEM",
      "spawns: 3",
      "borrows: 3",
      "it goes on",
    ],
    got: (place) => forks(place, 1, ["3", "waits", "starts", "spawns", "borrows"]),
  },
  {
    name: "with room for one more it forks again and again",
    right: [0, "starts: 50", "waits: 50", "starts: 50", "it goes on"],
    got: (place) => forks(place, 2, ["50", "starts", "waits", "starts"]),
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
