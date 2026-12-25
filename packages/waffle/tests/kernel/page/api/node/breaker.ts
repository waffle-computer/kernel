/** What the cases of lost Workers need, for threads of Node and Bun. No thread says that it ends: only its lock tells. */
import { startWithPrograms } from "../../../../../kernel/node/machine.ts"
import { PROGRAM } from "../../../../../kernel/node/places.ts"
import { type Breaker, Order } from "../life/lost-cases.ts"
import { moduleOf } from "./thread-cases.ts"

const ORDERS = "thread-orders"
const STATUS = 3
/** The kernel may start a third one, and then nobody could say which of them has a program. So that one never comes up. */
const LAST = 1
/** What the kernel starts for programs, which also does what the page tells it by the kernel's number for it. */
const code = `import ${JSON.stringify(PROGRAM.href)}
const orders = new BroadcastChannel("${ORDERS}")
const say = globalThis.postMessage.bind(globalThis)
let own
addEventListener("message", ({ data }) => {
  if ("setup" in data) own = data.setup.number
})
globalThis.postMessage = (message, more) => {
  const isReady = "ready" in message
  if (isReady && own > ${LAST}) return
  say(message, more)
  if (isReady) orders.postMessage({ ready: own })
}
orders.onmessage = ({ data }) => {
  if (!("to" in data) || data.to !== own) return
  if (data.order === "${Order.Close}") process.exit(${STATUS})
  setTimeout(() => { throw new Error("broken on purpose") }, 0)
}`

export function breakerInHost(firstPrograms: Parameters<typeof startWithPrograms>[0]): Breaker {
  const channel = new BroadcastChannel(ORDERS)
  let [ready, isShort] = [0, false]
  const tell = (number: number, order: Order): void => channel.postMessage({ to: number, order })
  channel.onmessage = ({ data }: MessageEvent<{ readonly ready: number }>) => {
    ready++
    if (isShort) tell(data.ready, Order.Close)
  }
  return {
    start: startWithPrograms(firstPrograms, new URL(moduleOf(code))),
    ready: () => ready,
    tell,
    shorten(isNowShort) {
      isShort = isNowShort
      return ready
    },
    end: () => channel.close(),
  }
}
