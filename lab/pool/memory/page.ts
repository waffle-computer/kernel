// What an idle Worker costs, as the growth of the browser process that holds the page.
import { Kernel } from "../kernel/kernel.ts"
import { PAGE_OWNER } from "../kernel/layout.ts"
import { programs, System } from "../shell/page.ts"
import { EXPECTED, SCRIPT } from "../shell/script.ts"
import type { Idle } from "../shell/worker.ts"

interface Request {
  readonly count: number
  /** "shells": also runs the long script several times, so that Workers held shells and their children.
   * "stopped": start, use and terminate a pool `rounds` times, to see whether anything stays behind. */
  readonly stage: "none" | "empty" | "started" | "used" | "shells" | "stopped"
  readonly rounds?: number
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

async function use(system: System, count: number): Promise<void> {
  // One stage per Worker, all alive together, several times.
  const cats = Array.from({ length: count - 1 }, () => "cat").join(" | ")
  for (let i = 0; i < 6; i++) {
    const { output } = await system.shell(`echo x | ${cats}`)
    if (output !== "x\n") throw new Error(`wrong: ${output}`)
  }
}

async function useShells(system: System): Promise<void> {
  for (let i = 0; i < 6; i++) {
    const { output } = await system.shell(SCRIPT)
    if (output !== EXPECTED) throw new Error(`wrong: ${output}`)
  }
}

/** Workers that wait in Atomics.wait when they are terminated: does the browser give their memory back? */
async function stopRounds({ count, idle, givenMemory, rounds = 6 }: Request) {
  const mib: number[] = []
  const threads: number[] = []
  const note = async () => {
    await sleep(1200)
    const { pssKiB, threads: running } = await measure()
    mib.push(Math.round(pssKiB / 1024))
    threads.push(running)
  }
  await note()
  for (let i = 0; i < rounds; i++) {
    const system = await System.start({ workers: count, idle, givenMemory })
    await use(system, count)
    system.stop()
    await note()
  }
  return { count, stage: "stopped", idle, givenMemory, mib, threads }
}

;(globalThis as any).runBench = async (request: Request) => {
  const { count, stage, idle, givenMemory, settleMs = 1500 } = request
  await programs(givenMemory)
  if (stage === "stopped") return stopRounds(request)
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
  if (stage === "started" || stage === "used" || stage === "shells") system = await System.start({ workers: count, idle, givenMemory })
  if (stage === "used" || stage === "shells") await use(system!, count)
  if (stage === "shells") await useShells(system!)
  await sleep(100)
  const right = await measure()
  await sleep(settleMs)
  const after = await measure()
  const per = (value: Memory) => ({
    pssKiB: Math.round((value.pssKiB - before.pssKiB) / Math.max(1, count)),
    privateKiB: Math.round((value.privateKiB - before.privateKiB) / Math.max(1, count)),
  })
  return { count, stage, idle, givenMemory, before: before.pssKiB, perWorkerAtOnce: per(right), perWorkerSettled: per(after), threads: after.threads - before.threads, writtenPages: system && new Kernel(system.shared, PAGE_OWNER).pagesHeld() }
}
