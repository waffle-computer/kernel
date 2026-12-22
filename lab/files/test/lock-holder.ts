/** Holds the lock until somebody has noted there that they wait, or for `LIMIT_MS`. See `lock.test.ts`. */
import { Head, LOCK_WAITERS } from "../src/shared/layout.ts"
import { SharedLock } from "../src/shared/lock.ts"

const LIMIT_MS = 1000
self.onmessage = ({ data: words }: MessageEvent<Int32Array>) => {
  const lock = new SharedLock(words, 2)
  lock.take()
  postMessage("held")
  const end = performance.now() + LIMIT_MS
  let isNoted = false
  while (!isNoted && performance.now() < end) isNoted = (Atomics.load(words, Head.LOCK) & LOCK_WAITERS) !== 0
  lock.drop()
  postMessage(isNoted)
}
