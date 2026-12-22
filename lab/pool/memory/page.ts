// What an idle Worker costs, as the growth of the browser process that holds the page.
import { programs, System } from "../shell/page.ts"
import type { Idle } from "../shell/worker.ts"

interface Request {
  readonly count: number
  readonly stage: "none" | "empty" | "started" | "used"
  readonly idle?: Idle
  readonly givenMemory?: boolean
  readonly settleMs?: number
}
interface Memory {
  readonly pssKiB: number
  readonly privateKiB: number
  readonly threads: number
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const measure = () => (globalThis as any).contentMemory() as Promise<Memory>

;(globalThis as any).runBench = async ({ count, stage, idle, givenMemory, settleMs = 1500 }: Request) => {
  await programs(givenMemory)
  await sleep(settleMs)
  const before = await measure()
  if (stage === "empty") {
    const url = URL.createObjectURL(new Blob(["onmessage=()=>postMessage(0)"], { type: "text/javascript" }))
    for (let i = 0; i < count; i++) {
      const worker = new Worker(url)
      await new Promise((resolve) => {
        worker.onmessage = resolve
        worker.postMessage(0)
      })
      ;((globalThis as any).kept ??= []).push(worker)
    }
  }
  let system: System | undefined
  if (stage === "started" || stage === "used") system = await System.start({ workers: count, idle, givenMemory })
  if (stage === "used") {
    // One stage per Worker, all alive together, several times.
    const cats = Array.from({ length: count - 1 }, () => "cat").join(" | ")
    for (let i = 0; i < 6; i++) {
      const { output } = await system!.shell(`echo x | ${cats}`)
      if (output !== "x\n") throw new Error(`wrong: ${output}`)
    }
  }
  await sleep(100)
  const right = await measure()
  await sleep(settleMs)
  const after = await measure()
  const per = (value: Memory) => ({
    pssKiB: Math.round((value.pssKiB - before.pssKiB) / Math.max(1, count)),
    privateKiB: Math.round((value.privateKiB - before.privateKiB) / Math.max(1, count)),
  })
  return { count, stage, idle, givenMemory, before: before.pssKiB, perWorkerAtOnce: per(right), perWorkerSettled: per(after), threads: after.threads - before.threads }
}
