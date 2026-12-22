// Is the memory that Workers write down the memory that is alive? bun kill/accounting.ts [given]
import { ForkPlacement } from "../guest/worker-host.ts"
import { Kernel } from "../kernel/kernel.ts"
import { KERNEL_BYTES, MAX_WORKERS, PAGE_OWNER, W, WORKER_BASE } from "../kernel/layout.ts"
import type { Outcome } from "../shell/driver.ts"
import { localPrograms, startLocal } from "../shell/local.ts"
import { EXPECTED, SCRIPT } from "../shell/script.ts"
import { Idle } from "../shell/worker.ts"
import { type Answer, CHANNEL, Phase, PHASE } from "./accounting-worker.ts"

const WORKERS = 6
const HANG_MS = 20_000
const ENTRY = new URL("./accounting-worker.ts", import.meta.url)
const given = process.argv.includes("given")
const napMs = process.argv.includes("naps") ? 100 : 0
const programs = await localPrograms(given)
const failures: string[] = []
const fail = (text: string) => failures.push(text)

async function round(fork: ForkPlacement, keepPages?: number) {
  const shared = new SharedArrayBuffer(KERNEL_BYTES)
  const kernel = new Kernel(shared, PAGE_OWNER)
  const word = (worker: number, at: number) => Atomics.load(kernel.words, WORKER_BASE + worker * W.WORDS + at)
  const options = { fork, reuse: true, spins: 200, trace: false, keepPages, napMs }
  const start = (role: "pool" | "driver", worker: number) =>
    startLocal({ role, shared, worker, programs, files: {}, options, idle: Idle.Async }, role === "pool" ? ENTRY : undefined)
  const pool = await Promise.all(Array.from({ length: WORKERS }, (_, i) => start("pool", i + 1)))
  const driver = await start("driver", 0)
  const shell = (script: string, times = 1) =>
    new Promise<Outcome>((resolve) => {
      driver.onmessage = (event) => resolve(event.data)
      driver.postMessage({ argv: ["dash", "-c", script], times })
    })
  const channel = new BroadcastChannel(CHANNEL)
  const alive = async (): Promise<Map<number, number>> => {
    const answers = new Map<number, number>()
    await new Promise<void>((resolve) => {
      channel.onmessage = ({ data }) => {
        const { worker, pages } = data as Answer
        answers.set(worker, pages)
        if (answers.size === WORKERS) resolve()
      }
      channel.postMessage("count")
    })
    return answers
  }

  const watchdog = setTimeout(() => {
    const phases = Array.from({ length: WORKERS }, (_, i) => `worker ${i + 1}: ${Phase[word(i + 1, PHASE)]}`)
    console.log(kernel.describe().concat(phases, `${fork}: HUNG`).join("\n"))
    process.exit(2)
  }, HANG_MS)
  const { output } = await shell(SCRIPT, 3)
  if (output !== EXPECTED) fail(`${fork}: the script differs`)
  const commands = 200
  const before = Array.from({ length: MAX_WORKERS }, (_, worker) => word(worker, W.Dropped)).reduce((a, b) => a + b)
  await shell("clear", commands)
  await Bun.sleep(50)
  const dropped = Array.from({ length: MAX_WORKERS }, (_, worker) => word(worker, W.Dropped)).reduce((a, b) => a + b) - before
  const real = await alive()
  const rows = Array.from(real, ([worker, pages]) => ({ worker, written: word(worker, W.Pages), alive: pages }))
  for (const { worker, written, alive: pages } of rows) if (written !== pages) fail(`${fork}: worker ${worker} wrote ${written}, alive ${pages}`)

  // A marked Worker stays charged until it is gone.
  const total = kernel.memoryHeld().pages
  const victim = rows.toSorted((a, b) => b.written - a.written)[0]!.worker
  const share = word(victim, W.Pages)
  await kernel.condemnAsync(victim)
  if (kernel.memoryHeld().pages !== total) fail(`${fork}: marking changed the total`)
  const gone = new Promise((resolve) => pool[victim - 1]!.addEventListener("close", resolve))
  pool[victim - 1]!.terminate()
  await gone
  if (kernel.memoryHeld().pages !== total) fail(`${fork}: terminate() changed the total`)
  await kernel.recover(victim)
  if (kernel.memoryHeld().pages !== total - share) fail(`${fork}: ${kernel.memoryHeld().pages} pages after recovery, expected ${total - share}`)
  clearTimeout(watchdog)
  channel.close()
  for (const worker of pool.concat(driver)) worker.terminate()
  return { fork, keepPages, total, droppedPerCommand: dropped / commands, rows: rows.toSorted((a, b) => a.worker - b.worker).map(({ written, alive: pages }) => `${written}/${pages}`).join(" ") }
}

const EVERYTHING = 10_000
for (const fork of [ForkPlacement.Home, ForkPlacement.Stay, ForkPlacement.Away]) console.log(JSON.stringify(await round(fork)))
if (given) console.log(JSON.stringify(await round(ForkPlacement.Home, EVERYTHING)))
console.log(failures.length === 0 ? "RIGHT" : failures.join("\n"))
process.exit(failures.length === 0 ? 0 : 1)
