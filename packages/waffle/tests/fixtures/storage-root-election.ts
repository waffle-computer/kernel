import type { Page } from "playwright"
import { DISKFS_OPFS_ROOT } from "../../vfs/diskfs/opfs-layout.js"

const VOTERS = 6
/** Every site below gets a third of them. */
const ROUNDS = 60
/** Hang cap for one election, and for a Worker to take or close its file. */
const ELECTION_CAP_MS = 30_000
/** A directory with an open file but no mark, as a page leaves that wrote after a clear. */
const LEFTOVER = `${DISKFS_OPFS_ROOT}-left`

/** What the page asks an election Worker for. */
export const ElectionCall = Object.freeze({
  /** Elect a storage root and name it. */
  Elect: "elect",
  /** Make the leftover directory and keep a file in it open. */
  Hold: "hold",
  /** Close that file. */
  Release: "release",
} as const)

export type ElectionRequest =
  | { readonly call: typeof ElectionCall.Elect | typeof ElectionCall.Release }
  | { readonly call: typeof ElectionCall.Hold; readonly directory: string }

export interface ElectionReply {
  /** The name of the elected root's volumes directory. */
  readonly disks?: string
  readonly error?: string
}

/** What a round starts from. */
interface ElectionSite {
  /** A directory that another Worker holds a file open in. */
  readonly leftover?: string
  /** Storage without a suffix, which the round must then keep. */
  readonly plain?: string
}

const SITES: readonly ElectionSite[] = [
  {},
  { leftover: LEFTOVER },
  { leftover: LEFTOVER, plain: DISKFS_OPFS_ROOT },
]

/**
 * Workers elect a storage root for a site at the same moment, with no lock between them, over and
 * over. Each round one of them is terminated partway. The others always name the same root, also
 * beside a leftover directory with an open file. Returns how many elections ran.
 */
export async function verifyElections(page: Page, workerUrl: string): Promise<number> {
  const split = await page.evaluate(runElections, {
    workerUrl,
    voters: VOTERS,
    rounds: ROUNDS,
    capMs: ELECTION_CAP_MS,
    sites: SITES,
    calls: ElectionCall,
    root: DISKFS_OPFS_ROOT,
  })
  if (split) throw new Error(`Workers that elected a storage root together: ${split}`)
  return ROUNDS
}

interface ElectionRun {
  readonly workerUrl: string
  readonly voters: number
  readonly rounds: number
  readonly capMs: number
  readonly sites: readonly ElectionSite[]
  readonly calls: typeof ElectionCall
  readonly root: string
}

/** Runs in the page. Answers what went wrong, or undefined. */
async function runElections(run: ElectionRun) {
  const { workerUrl, voters, rounds, capMs, sites, calls, root } = run
  const ask = (worker: Worker, request: ElectionRequest) =>
    new Promise<ElectionReply>((resolve) => {
      const timer = setTimeout(() => resolve({ error: "no answer" }), capMs)
      worker.onmessage = ({ data }: MessageEvent<ElectionReply>) => {
        clearTimeout(timer)
        resolve(data)
      }
      worker.postMessage(request)
    })
  const elect = async (worker: Worker) => {
    const { disks, error } = await ask(worker, { call: calls.Elect })
    return disks ?? `failed: ${error}`
  }
  const empty = async (opfs: FileSystemDirectoryHandle) => {
    const names: string[] = []
    const listed = opfs as unknown as { keys(): AsyncIterable<string> }
    for await (const name of listed.keys()) names.push(name)
    // The last round's quitter may still remove its own; what stays only starts a fuller site.
    for (const name of names) await opfs.removeEntry(name, { recursive: true }).catch(() => {})
  }
  const agreed = (names: ReadonlySet<string>, { leftover, plain }: ElectionSite) => {
    const [name] = names
    if (names.size !== 1 || !name) return false
    return plain ? name === plain : name.startsWith(`${root}-`) && name !== leftover
  }
  const start = () => new Worker(workerUrl, { type: "module" })
  const opfs = await navigator.storage.getDirectory()
  const workers = Array.from({ length: voters }, start)
  const holder = start()
  for (let round = 0; round < rounds; round++) {
    const site = sites[round % sites.length]!
    await empty(opfs)
    if (site.leftover) {
      const { error } = await ask(holder, { call: calls.Hold, directory: site.leftover })
      if (error) return `round ${round}, holding a file: ${error}`
    }
    if (site.plain) await opfs.getDirectoryHandle(site.plain, { create: true })
    const quitter = start()
    quitter.postMessage({ call: calls.Elect })
    const elected = Promise.all(workers.map(elect))
    setTimeout(() => quitter.terminate(), round % 10)
    const names = new Set(await elected)
    if (!agreed(names, site)) return `round ${round}: ${Array.from(names).join(", ")}`
    if (site.leftover) await ask(holder, { call: calls.Release })
  }
  for (const worker of workers.concat(holder)) worker.terminate()
  return undefined
}
