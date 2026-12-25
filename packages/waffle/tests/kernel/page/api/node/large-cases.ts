/** Files that shared memory has no room for. A thread of their own keeps them, and it starts only when somebody needs it. */
import { startWithPrograms, type ThreadModules } from "../../../../../kernel/node/machine.ts"
import { DISK, PROGRAM } from "../../../../../kernel/node/places.ts"
import type { Runtime } from "../../../../../runtime.ts"
import { ENV, type PageCase, Place, sleep } from "../case.ts"
import { sh } from "../life/in-page.ts"
import { leftBy, until, withRuntime } from "../life/tools.ts"
import { moduleOf } from "./thread-cases.ts"

const MIB = 1 << 20
const IN_WORK = { cwd: "/work" }
/** `seq 1 4000000` four times, with the `cksum` that Linux gives for all of it. */
const NUMBERS = "for i in 1 2 3 4; do seq 1 4000000; done >a; cksum <a"
const SUM = "4198403560 123555584\n"
const FILE_MIB = 123_555_584 / MIB
/**
 * Bun gives the memory of a deleted file back, and Node keeps it for the next one. So after the first file neither may need much more,
 * but it would be four files more if nobody freed them.
 */
const FILES = 5
const MOST_MORE_MIB = 2 * FILE_MIB
const used = (): number => process.memoryUsage.rss() / MIB

const COUNT = 50_000
const BYTES = 700
const FILL = "while :; do head -c 20000000 /dev/zero >a; done"
/** The thread is still starting when the first of them end, and works for the last ones. */
const STOPS = 12
const STOP_STEP_MS = 25
/** Longer than any of them takes, but not as long as `dispose()` waits for a thread that never ends. */
const STOP_LIMIT_MS = 4000

const ORDERS = "disk-orders"
const LOOK_MS = 20
/** The kernel's own module, for a thread that ends once the page says so. It sleeps without hearing messages, so it looks at a word. */
const breakable = new URL(
  moduleOf(`const orders = new BroadcastChannel("${ORDERS}")
const flag = await new Promise((resolve) => {
  orders.onmessage = ({ data }) => resolve(data)
  orders.postMessage("here")
})
orders.close()
const { wait } = Atomics
Atomics.wait = (words, at, value, limitMs = Infinity) => {
  if (Atomics.load(flag, 0) !== 0) process.exit(3)
  return wait(words, at, value, Math.min(limitMs, ${LOOK_MS}))
}
await import(${JSON.stringify(DISK.href)})`),
)
const FILES_LOST = "The files in memory are lost: the Worker that keeps them has ended"

type FirstPrograms = Parameters<typeof startWithPrograms>[0]
/** `work` gets what `onError` has heard, and what ends the thread for files by itself. */
async function withBreakable<T>(
  firstPrograms: FirstPrograms,
  work: (runtime: Runtime, heard: readonly string[], end: () => void) => Promise<T>,
): Promise<T> {
  const heard: string[] = []
  const onError = (error: unknown): void => void heard.push(String(error))
  const flag = new Int32Array(new SharedArrayBuffer(4))
  const orders = new BroadcastChannel(ORDERS)
  orders.onmessage = () => orders.postMessage(flag)
  const modules: ThreadModules = { program: () => PROGRAM, disk: () => breakable }
  const end = (): void => void Atomics.store(flag, 0, 1)
  try {
    return await withRuntime(
      { onError },
      (runtime) => work(runtime, heard, end),
      startWithPrograms(firstPrograms, modules),
    )
  } finally {
    orders.close()
  }
}

export const largeCases = (firstPrograms: FirstPrograms): readonly PageCase[] => [
  {
    name: "a file of more than 100 MB keeps its contents, and the next ones get its memory once it is deleted",
    right: [SUM.repeat(FILES), true],
    async got(place) {
      const said: string[] = []
      const kept: number[] = []
      for (let file = 0; file < FILES; file++) {
        const { out, err } = await place.sh(NUMBERS, IN_WORK)
        await place.sh("rm a", IN_WORK)
        said.push(out + err)
        kept.push(used())
      }
      return [said.join(""), kept.at(-1)! - kept[0]! < MOST_MORE_MIB]
    },
  },
  {
    name: "many small files have room",
    right: [`${COUNT} files, 0 wrong\n${COUNT} files, 0 wrong\n0\n`, ""],
    async got(place) {
      const { out, err } = await place.sh(
        `many-files make ${COUNT} ${BYTES}; many-files check ${COUNT} ${BYTES}; rm -r d*; ls | wc -l`,
        IN_WORK,
      )
      return [out, err]
    },
  },
  {
    name: "a runtime ends at once while its programs write large files, and nothing of it is left",
    right: [[], {}],
    async got(place) {
      await place.runtime.dispose()
      const late: string[] = []
      const left = await leftBy(async () => {
        for (let restMs = 0; restMs < STOPS * STOP_STEP_MS; restMs += STOP_STEP_MS) {
          const { runtime } = new Place()
          await runtime.filesystem.ready()
          runtime.run("/bin/sh", ["-c", FILL], { env: ENV, ...IN_WORK }).catch(() => {})
          await sleep(restMs)
          const started = performance.now()
          await runtime.dispose()
          const tookMs = performance.now() - started
          if (tookMs > STOP_LIMIT_MS) late.push(`${tookMs} ms after ${restMs} ms`)
        }
      })
      return [late, left]
    },
  },
  {
    name: "when the thread that keeps files ends by itself, that is said once, small files stay, and the next runtime works",
    right: ["lost\nkept\n", "no more\n", [`VfsErrnoError: ${FILES_LOST}`], SUM, {}],
    async got(place) {
      await place.runtime.dispose()
      const said: unknown[] = []
      const left = await leftBy(async () => {
        await withBreakable(firstPrograms, async (runtime, heard, end) => {
          await sh(runtime, `cd /work; ${NUMBERS}; echo kept >b`)
          end()
          await until(() => heard.length > 0)
          said.push(await sh(runtime, "cd /work; cksum <a 2>/dev/null || echo lost; cat b"))
          said.push(await sh(runtime, "echo x 2>/dev/null >/work/c || echo no more"), heard)
        })
        said.push(await withRuntime({}, (runtime) => sh(runtime, `cd /work; ${NUMBERS}`)))
      })
      return said.concat(left)
    },
  },
]
