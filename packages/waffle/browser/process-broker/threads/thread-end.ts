import type { ThreadWorkerRecord } from "./worker-record.js"

/** How long a returned thread's Worker has to prove that the thread ended. */
const THREAD_END_WAIT_MS = 250

/**
 * Whether `worker`'s thread ended within the limit, before anything else stopped the Worker. A miss
 * says nothing about the next thread: the bootstrap that reports a return always reports the end.
 */
export async function threadEndProven({
  ended,
}: Pick<ThreadWorkerRecord, "ended">): Promise<boolean> {
  const limit = setTimeout(() => ended.resolve(false), THREAD_END_WAIT_MS)
  try {
    return await ended.promise
  } finally {
    clearTimeout(limit)
  }
}
