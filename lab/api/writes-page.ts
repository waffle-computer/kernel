/** How long the page takes to write a small file, alone and while four programs copy a tree again and again. */
import type { KernelRuntime } from "../../packages/waffle/kernel/page/api/page.ts"
import { createRuntime } from "../../packages/waffle/kernel/page/api/start.ts"
import { clearTally, tally } from "./trace.ts"

const SH = "/usr/bin/dash"
const ENV = { PATH: "/usr/bin:/bin" }
const COPIES = 4
const FILES = 200
const WRITES = 200
const FILE_BYTES = 4096
/** Files that an editor has open, say. */
const NAMES = 20
/** Between two writes, so that they meet the copies in all their steps. */
const PAUSE_MS = 10

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
const round = (ms: number): number => Number(ms.toFixed(2))
/** Milliseconds of all writes: half of them, 95 of 100 and all took at most so long. And how often the work of one began again. */
interface Took {
  readonly median: number
  readonly p95: number
  readonly longest: number
  readonly over100: number
  /** A write is three works: open, write, close. */
  readonly works: number
  readonly again: number
  readonly againForLock: number
  readonly goesMost: number
}
async function measure({ filesystem }: KernelRuntime): Promise<Took> {
  const bytes = new Uint8Array(FILE_BYTES).fill(7)
  const all: number[] = []
  clearTally()
  for (let i = 0; i < WRITES; i++) {
    const from = performance.now()
    await filesystem.writeFile(`/work/page-${i % NAMES}`, bytes)
    all.push(performance.now() - from)
    await pause(PAUSE_MS)
  }
  const { works, goes, taken, goesMost } = tally
  all.sort((a, b) => a - b)
  const at = (share: number): number => round(all[Math.ceil(all.length * share) - 1]!)
  return { median: at(0.5), p95: at(0.95), longest: at(1), over100: all.filter((ms) => ms > 100).length, works, again: goes - works, againForLock: taken, goesMost }
}
const COPY = "while :; do cp -r /work/from /work/to-$0 && rm -r /work/to-$0 && echo x; done"
export async function writes(): Promise<unknown> {
  const runtime = createRuntime({ filesystem: { storage: "opfs", name: `writes-${Math.random()}` } })
  const fill = `mkdir /work/from; i=0; while [ $i -lt ${FILES} ]; do head -c ${FILE_BYTES} /dev/zero > /work/from/$i; i=$((i+1)); done; ls /work/from | wc -l`
  const made = await runtime.run(SH, ["-c", fill], { env: ENV })
  const alone = await measure(runtime)
  const copied = Array.from({ length: COPIES }, () => 0)
  const begun = copied.map(() => Promise.withResolvers<void>())
  const programs = copied.map((_, i) =>
    runtime.spawn(SH, ["-c", COPY, String(i)], {
      env: ENV,
      stdout: {
        limitBytes: 0,
        onChunk: (bytes): undefined => {
          copied[i]! += bytes.length / 2
          begun[i]!.resolve()
        },
      },
    }),
  )
  await Promise.all(begun.map(({ promise }) => promise))
  const [before, from] = [copied.slice(), performance.now()]
  const beside = await measure(runtime)
  const seconds = (performance.now() - from) / 1000
  const copies = copied.map((count, i) => count - before[i]!)
  await Promise.all(programs.map((program) => program.kill()))
  await runtime.dispose()
  return { files: new TextDecoder().decode(made.stdout.bytes).trim(), errors: new TextDecoder().decode(made.stderr.bytes), alone, beside, seconds: round(seconds), copies }
}
