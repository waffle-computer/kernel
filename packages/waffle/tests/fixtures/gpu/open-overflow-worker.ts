import { GraphicsMessage } from "../../../browser/display/protocol.js"
import "../../../browser/preview1-worker.js"

// A guest Worker whose stack ends inside `runtime_gpu.open`, right after it asked the page for the
// connection. The engine decides where a real overflow lands, and it rarely lands there.

const postMessage = MessagePort.prototype.postMessage
const recurse = (): number => {
  const deeper = recurse()
  return deeper + 1
}

MessagePort.prototype.postMessage = function (message: unknown, options?: object) {
  postMessage.call(this, message, options)
  if ((message as { type?: unknown } | null)?.type === GraphicsMessage.OPEN) recurse()
}
