import { allocateSharedControl } from "../../memory/control.js"
import {
  Int32ArrayConstructor,
  reflectApply,
  SharedArrayBufferConstructor,
} from "../../proc/intrinsics.js"
import type { RuntimeWorkerHost, RuntimeWorkerMessage } from "./contracts.js"

// The default Worker host is guest-visible. Capture its native hooks at module load;
// explicit embedding hosts supply trusted callbacks, captured once at bootstrap entry.
const defaultPostMessage = globalThis.postMessage
const defaultAddEventListener = globalThis.addEventListener
const defaultRemoveEventListener = globalThis.removeEventListener

export function createSleepCell(host: RuntimeWorkerHost): Int32Array | null {
  if (!host.crossOriginIsolated || typeof SharedArrayBufferConstructor !== "function") return null
  return new Int32ArrayConstructor(allocateSharedControl(Int32ArrayConstructor.BYTES_PER_ELEMENT))
}

export function captureWorkerHost(host: RuntimeWorkerHost) {
  const postMethod = host === globalThis ? defaultPostMessage : host.postMessage
  const addListener = host === globalThis ? defaultAddEventListener : host.addEventListener
  const removeListener = host === globalThis ? defaultRemoveEventListener : host.removeEventListener
  const postToHost = (message: RuntimeWorkerMessage, transfer?: Transferable[]) => {
    reflectApply(postMethod, host, transfer ? [message, transfer] : [message])
  }
  return { postToHost, addListener, removeListener }
}
