/// <reference lib="webworker" />
/** For `stuck.ts`: the real Worker for programs. Once it is told to, it takes the kernel's lock, begins a change and computes for ever. */
import { bind } from "../../../kernel/worker/start/join.ts"
import { workerWith } from "../../../kernel/worker/receive.ts"
import type { ToWorker } from "../../../kernel/worker/messages.ts"
import { G } from "../../../kernel/tables/layout.ts"
import { LockKeeper } from "../../kernel/lock-keeper.ts"
import { STUCK } from "./stuck-word.ts"

/** No kernel has so many blocks. */
const UNFINISHED = 77

const { receive } = workerWith(bind)
let keeper: LockKeeper | undefined
onmessage = (event: MessageEvent<ToWorker | typeof STUCK>): unknown => {
  const { data } = event
  if (data === STUCK) return getStuck()
  if ("setup" in data) keeper = new LockKeeper(data.setup, data.setup.number)
  return receive(event as MessageEvent<ToWorker>)
}
function getStuck(): never {
  while (!keeper!.tryTake());
  keeper!.cutOff(G.Blocks, UNFINISHED)
  postMessage(STUCK)
  for (;;);
}
