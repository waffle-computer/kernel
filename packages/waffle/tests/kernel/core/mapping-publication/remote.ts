/// <reference lib="webworker" />
import {
  type CoreModules,
  Head,
  Kernel,
  type KernelLayout,
  LOCK_WAITERS,
  wordsOf,
} from "../../core.ts"

export interface Start {
  modules: CoreModules
  at: KernelLayout
  owner: number
}
export interface Held {
  hasLock: boolean
}

/** Has the kernel's lock until somebody says in the lock's word that they wait for it. */
onmessage = ({ data: { modules, at, owner } }: MessageEvent<Start>) => {
  const { mutex } = new Kernel(wordsOf(modules), at, owner)
  mutex.take()
  postMessage({ hasLock: mutex.held() } satisfies Held)
  const words = new Int32Array(wordsOf(modules))
  while ((Atomics.load(words, at.base + Head.LOCK) & LOCK_WAITERS) === 0) {}
  mutex.drop()
}
