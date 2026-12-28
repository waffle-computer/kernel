/** How much shared memory a page has, and a limit for that. */
import { reservedFor } from "../../../../../kernel/worker/settled.ts"
import {
  bytes,
  declareSharedMemoryPlatform,
  type SharedMemoryDeclaration,
} from "../../../../../memory/platform.ts"
import { PROGRAM_MAX_MEMORY_PAGES } from "../../../../../memory/shared-memory-limits.ts"
import { type Place, sleep } from "../case.ts"

const LOOKS = 500
const LOOK_MS = 10
export const PAGE_BYTES = 65536
/** Of every program with threads. In WebKit there is a page more for each Worker. */
export const THREADS_BYTES = reservedFor(PROGRAM_MAX_MEMORY_PAGES) * PAGE_BYTES

export const reserved = ({ runtime }: Place): number =>
  runtime.sharedMemory.snapshot().reservedBytes
/** The page hears of a new memory by a message, which can come after the end of the program. */
export async function reaches(place: Place, wanted: number): Promise<boolean> {
  for (let look = 0; look < LOOKS && reserved(place) !== wanted; look++) await sleep(LOOK_MS)
  return reserved(place) === wanted
}
export const atMost = (budget: number): SharedMemoryDeclaration =>
  declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(budget),
    counts: { fixedBuffer: true, sharedMemory: true, privateMemory: false },
  })
/** What a system without programs has. Its runtime is over then, and nothing counts any more. */
export async function emptySystem(place: Place): Promise<number> {
  await place.runtime.filesystem.ready()
  const size = reserved(place)
  await place.runtime.dispose()
  if (!(await reaches(place, 0))) throw new Error(`${reserved(place)} bytes are left`)
  return size
}
