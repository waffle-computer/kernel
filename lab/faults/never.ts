/// <reference lib="webworker" />
/** Import this first in the Worker that checks programs: it never comes back from one with a certain mark. */
import type { ToAdmission } from "../../packages/waffle/kernel/worker/messages.ts"
import { isNever } from "./outsider.ts"

addEventListener("message", (event) => {
  const { source } = (event as MessageEvent<ToAdmission>).data
  if (!isNever(source)) return
  event.stopImmediatePropagation()
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)
})
