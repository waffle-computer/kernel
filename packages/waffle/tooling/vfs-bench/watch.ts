/**
 * Filesystem watch benchmark: creates folders one at a time on an in-memory volume while watches
 * are open, and records the time spent in the creates alone. Times are recorded, never asserted.
 * See docs/benchmarks/README.md.
 *
 *   bun run bench:watch [--runs 9]
 */
import { VfsEngine } from "../../vfs/engine.js"
import { TmpfsBudget, TmpfsDriver } from "../../vfs/tmpfs.js"
import type { VfsRootedFilesystem } from "../../vfs/rooted.js"
import type { WatchBatch } from "../../vfs/types.js"
import { median } from "./analysis.js"

const DEFAULT_RUNS = 9
const VOLUME_BYTES = 256 * 1024 * 1024
const FIXED_FOLDERS = 1_500

interface Bench {
  readonly name: string
  readonly folders: number
  /** Opens the watches that exist before the first folder is created. */
  readonly before?: (bench: Scene) => Promise<void>
  /** Opens a watch on the folder that was just created. */
  readonly each?: (bench: Scene, folder: string) => Promise<void>
}

/** Milliseconds in the creates of one run. */
interface Spent {
  readonly wall: number
  readonly cpu: number
}

interface Scene {
  watch(path: string, recursive: boolean): Promise<void>
}

const watchEach = async (scene: Scene, folder: string) => scene.watch(folder, false)

const BENCHES: readonly Bench[] = [
  ...[750, 1_500, 3_000].flatMap((folders): Bench[] => [
    { name: `${folders} folders, no watch`, folders },
    { name: `${folders} folders, each watched`, folders, each: watchEach },
  ]),
  {
    name: "one watch on the parent",
    folders: FIXED_FOLDERS,
    before: (scene) => scene.watch("/tree", false),
  },
  {
    name: "one recursive watch on the root",
    folders: FIXED_FOLDERS,
    before: (scene) => scene.watch("/", true),
  },
  {
    name: "300 recursive watches on the root",
    folders: FIXED_FOLDERS,
    before: async (scene) => {
      for (let index = 0; index < 300; index++) await scene.watch("/", true)
    },
  },
  {
    name: "each folder watched recursively",
    folders: FIXED_FOLDERS,
    each: (scene, folder) => scene.watch(folder, true),
  },
]

/** Keep the queue empty, as a live watcher does, so no run measures overflow handling. */
async function drain(batches: AsyncIterable<WatchBatch>): Promise<void> {
  const reader = batches[Symbol.asyncIterator]()
  while (!(await reader.next()).done) {}
}

async function measure(bench: Bench): Promise<Spent> {
  const engine = new VfsEngine({ tmpfsBudget: new TmpfsBudget(VOLUME_BYTES) })
  const driver = new TmpfsDriver({ budget: engine.tmpfsBudget })
  await engine.mount({ at: "/", driver })
  const root = await engine.openRoot("/")
  const roots: VfsRootedFilesystem[] = []
  const drains: Promise<void>[] = []
  const scene: Scene = {
    async watch(path, recursive) {
      // Bound to its entry, as the page's watches are.
      const watched = await engine.openRoot(path)
      roots.push(watched)
      drains.push(drain(watched.watch({ recursive })))
    },
  }
  await root.mkdir("tree")
  await bench.before?.(scene)
  let wall = 0
  let cpu = 0
  for (let index = 0; index < bench.folders; index++) {
    const busy = process.cpuUsage()
    const started = performance.now()
    await root.mkdir(`tree/d${index}`)
    wall += performance.now() - started
    const { user, system } = process.cpuUsage(busy)
    cpu += (user + system) / 1_000
    await bench.each?.(scene, `/tree/d${index}`)
  }
  for (const watched of roots) await watched.close()
  await Promise.all(drains)
  await root.close()
  return { wall, cpu }
}

const runsFlag = process.argv.indexOf("--runs")
const runs = runsFlag === -1 ? DEFAULT_RUNS : Number(process.argv[runsFlag + 1])
if (!Number.isInteger(runs) || runs < 1) throw new Error("--runs takes a positive whole number")

const samples = BENCHES.map((): Spent[] => [])
// Whole rounds, so a slow moment on the host lands on every case instead of one.
for (const bench of BENCHES) await measure(bench)
for (let run = 0; run < runs; run++)
  for (const [index, bench] of BENCHES.entries()) samples[index]!.push(await measure(bench))

console.log(`Bun ${Bun.version}, ${runs} runs after one warm-up; milliseconds in mkdir alone\n`)
console.log("| Case | Median | Lowest | Highest | CPU |\n| --- | ---: | ---: | ---: | ---: |")
for (const [index, bench] of BENCHES.entries()) {
  const times = samples[index]!.map((sample) => sample.wall)
  const cpu = median(samples[index]!.map((sample) => sample.cpu))
  const cells = [median(times), Math.min(...times), Math.max(...times), cpu].map((ms) =>
    ms.toFixed(1),
  )
  console.log(`| ${bench.name} | ${cells.join(" | ")} |`)
}
