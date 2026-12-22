/// <reference lib="webworker" />
import type { Layout } from "../shared/layout.ts"
import { runOwner } from "../shared/owner-store.ts"

addEventListener("message", (event: MessageEvent<{ memory: SharedArrayBuffer; at: Layout; lanes: { lane: SharedArrayBuffer; owner: number }[]; bell: SharedArrayBuffer; spinMs: number }>) => {
  const { memory, at, lanes, bell, spinMs } = event.data
  postMessage({ ready: true })
  runOwner(memory, at, lanes, bell, spinMs)
})
