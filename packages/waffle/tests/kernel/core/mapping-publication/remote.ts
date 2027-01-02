/// <reference lib="webworker" />
import { type CoreModules, wordsOf } from "../../core.ts"
import type { KernelLayout } from "../../../../kernel/tables/memory.ts"
import { Head, LOCK_WAITERS } from "../../../../kernel/tables/store.ts"
import { holderOf, LockKeeper } from "../../lock-keeper.ts"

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
  const tables = { memory: wordsOf(modules), at }
  const keeper = new LockKeeper(tables, owner)
  keeper.take()
  postMessage({ hasLock: holderOf(tables) === owner + 1 } satisfies Held)
  const words = new Int32Array(wordsOf(modules))
  while ((Atomics.load(words, at.base + Head.LOCK) & LOCK_WAITERS) === 0) {}
  keeper.drop()
}
