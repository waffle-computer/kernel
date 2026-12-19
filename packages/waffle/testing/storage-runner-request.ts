import { RunnerRequest, ClearStorageTypes } from "./page-runner/storage-worker.js"

/** Clearing an origin takes well under a second; reaching this means the browser hangs. */
const CLEAR_CAP_MS = 30_000
/** A broken site answers a directory create after about 12 seconds, so this also outlasts that. */
export const FRESH_PAGE_CAP_MS = 60_000

/** `work`, or a failure naming `what` once `ms` pass, so no step of a case can hang it. */
export async function within<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  const expired = Promise.withResolvers<never>()
  const timer = setTimeout(() => expired.reject(new Error(`${what} took over ${ms} ms`)), ms)
  try {
    return await Promise.race([work, expired.promise])
  } finally {
    clearTimeout(timer)
  }
}

let requests = 0

/** Ask the runner, through the page, for something no page can do. Undefined when it cannot. */
async function askRunner(
  binding: RunnerRequest,
  argument: string | undefined,
  capMs: number,
): Promise<unknown> {
  const id = ++requests
  const answered = Promise.withResolvers<unknown>()
  const receive = (event: MessageEvent) => {
    const data = event.data as { runnerReply?: number; value?: unknown; error?: string } | undefined
    if (data?.runnerReply !== id) return
    if (data.error === undefined) answered.resolve(data.value)
    else answered.reject(new Error(data.error))
  }
  globalThis.addEventListener("message", receive)
  try {
    globalThis.postMessage({ runnerRequest: { id, binding, argument } })
    return await within(answered.promise, capMs, `The runner's ${binding}`)
  } finally {
    globalThis.removeEventListener("message", receive)
  }
}

/** Clear the origin's `storageTypes`, as Clear site data does; false when the runner cannot. */
export async function clearSiteData(storageTypes: ClearStorageTypes): Promise<boolean> {
  return (await askRunner(RunnerRequest.CLEAR_SITE_DATA, storageTypes, CLEAR_CAP_MS)) === true
}

/**
 * What a page opened now gets from creating a directory in the site's OPFS: the browser's error,
 * or undefined when it works. Only for a case `clearSiteData` cleared: other runners cannot ask.
 */
export async function freshPageOpfsError(directory: string): Promise<string | undefined> {
  const error = await askRunner(RunnerRequest.FRESH_PAGE_OPFS, directory, FRESH_PAGE_CAP_MS)
  return error as string | undefined
}

/** The directory a new page elected and saved a workspace file in. */
export async function saveInFreshPage(volume: string): Promise<string> {
  const disks = await askRunner(RunnerRequest.SAVE_WORKSPACE, volume, FRESH_PAGE_CAP_MS)
  if (typeof disks !== "string") throw new Error("The new page did not save the workspace")
  return disks
}

/** A clear-dependent case was explicitly selected, so a missing binding is a test failure. */
export async function clearAll(): Promise<void> {
  if (!(await clearSiteData(ClearStorageTypes.All))) throw new Error("The site was not cleared")
}
