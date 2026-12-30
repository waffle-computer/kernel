/** What runtimes that have ended still hold of this process's memory. */
import { setFlagsFromString } from "node:v8"
import { runInNewContext } from "node:vm"
import { collectGarbage } from "../../../../collect-garbage.ts"
import { DASH, ENV, Place, sleep } from "../case.ts"

const MIB = 1 << 20
const RUNTIMES = 10
const FILE = new Uint8Array(8 * MIB).fill(1)
/** Half of what is left when one of the runtimes leaves its file. */
const MOST_BYTES = FILE.length / 2
const LIMIT_MS = 20_000
const LOOK_MS = 20
/** After so many collections that free nothing more, the rest is there to stay. */
const VAIN_LOOKS = 10

/** Node has no call for a collection, but gives one to each new context once this flag is set. */
async function collectInNode(isDone: () => boolean): Promise<boolean> {
  setFlagsFromString("--expose-gc")
  const collect = runInNewContext("gc") as () => void
  for (const end = performance.now() + LIMIT_MS; performance.now() < end;) {
    collect()
    // `isDone` looks at a `WeakRef`, which keeps its object until this turn is over.
    if (isDone()) return true
    await sleep(LOOK_MS)
  }
  return false
}
const collected = (isDone: () => boolean): Promise<boolean> =>
  "Bun" in globalThis ? collectGarbage(isDone, LIMIT_MS) : collectInNode(isDone)

/** Uses a runtime and ends it. The answer keeps neither it nor its memory. */
async function used(): Promise<readonly WeakRef<object>[]> {
  const place = new Place()
  const { runtime } = place
  await runtime.filesystem.writeFile("/work/file", FILE)
  await runtime.run(DASH, ["-c", "cat /work/file | wc -c"], { env: ENV })
  const own = [new WeakRef(runtime), new WeakRef(place.files.w.buffer)]
  await runtime.dispose()
  return own
}
const areThere = (all: readonly WeakRef<object>[]): number =>
  all.filter((one) => one.deref() !== undefined).length
/** The bytes of all buffers and typed arrays. Bun's `arrayBuffers` leaves out a copy that `slice()` has made, and Node's `external` is late. */
function buffers(): number {
  const { arrayBuffers, external } = process.memoryUsage()
  return "Bun" in globalThis ? external : arrayBuffers
}
/** The same once everything is freed that nobody has any more. Node does that in the background, and some of it only after a second look. */
async function settledBuffers(): Promise<number> {
  let least = Infinity
  let vain = 0
  await collected(() => {
    const now = buffers()
    vain = now < least ? 0 : vain + 1
    least = Math.min(least, now)
    return vain === VAIN_LOOKS
  })
  return least
}

/**
 * What ten runtimes leave behind after a collection. Nothing is right. The size of the process says little about that: an engine
 * collects when it finds time, and keeps free memory for later, so without any leak it goes up and down by hundreds of MiB.
 */
export async function leftOver(): Promise<string> {
  // The first one loads what stays for all of them.
  const own = Array.from(await used())
  await collected(() => areThere(own) === 0)
  const before = await settledBuffers()
  for (let i = 0; i < RUNTIMES; i++) own.push(...(await used()))
  const more = (): number => buffers() - before
  if (await collected(() => areThere(own) === 0 && more() < MOST_BYTES)) return "nothing"
  return `${areThere(own)} of ${own.length} runtimes and memories, ${(more() / MIB).toFixed()} MiB in buffers`
}
