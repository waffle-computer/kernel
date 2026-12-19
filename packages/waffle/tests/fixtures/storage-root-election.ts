import type { Page } from "playwright"

const VOTERS = 6
const ROUNDS = 40
/** Hang cap for one election. */
const ELECTION_CAP_MS = 30_000

/**
 * Workers elect a storage root for an empty site at the same moment, with no lock between them, over
 * and over. Each round one of them is terminated partway. The others always name the same root.
 * Returns how many elections ran.
 */
export async function verifyElections(page: Page, workerUrl: string): Promise<number> {
  const split = await page.evaluate(runElections, {
    workerUrl,
    voters: VOTERS,
    rounds: ROUNDS,
    capMs: ELECTION_CAP_MS,
  })
  if (split) throw new Error(`Workers that elected a storage root together: ${split}`)
  return ROUNDS
}

interface ElectionRun {
  readonly workerUrl: string
  readonly voters: number
  readonly rounds: number
  readonly capMs: number
}

/** Runs in the page. Answers what went wrong, or undefined. */
async function runElections({ workerUrl, voters, rounds, capMs }: ElectionRun) {
  const elect = (worker: Worker) =>
    new Promise<string>((resolve) => {
      const timer = setTimeout(() => resolve("no answer"), capMs)
      worker.onmessage = ({ data }: MessageEvent<{ disks?: string; error?: string }>) => {
        clearTimeout(timer)
        resolve(data.disks ?? `failed: ${data.error}`)
      }
      worker.postMessage("elect")
    })
  const empty = async () => {
    const root = await navigator.storage.getDirectory()
    const names: string[] = []
    const listed = root as unknown as { keys(): AsyncIterable<string> }
    for await (const name of listed.keys()) names.push(name)
    // The last round's quitter may still remove its own; what stays only starts a fuller site.
    for (const name of names) await root.removeEntry(name, { recursive: true }).catch(() => {})
  }
  const start = () => new Worker(workerUrl, { type: "module" })
  const workers = Array.from({ length: voters }, start)
  for (let round = 0; round < rounds; round++) {
    await empty()
    const quitter = start()
    quitter.postMessage("elect")
    const elected = Promise.all(workers.map(elect))
    setTimeout(() => quitter.terminate(), round % 10)
    const names = new Set(await elected)
    const [name] = names
    if (names.size !== 1 || !name?.startsWith("waffle-disks-"))
      return `round ${round}: ${Array.from(names).join(", ")}`
  }
  for (const worker of workers) worker.terminate()
  return undefined
}
