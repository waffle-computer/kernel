// A program for Node whose own stack formatter throws while a connection ends. It prints how the
// connection and the connector end all the same.
import {
  Ending,
  answer,
  over,
  received,
  rest,
  sendAnswer,
  target,
  websocket,
  webtransport,
} from "./played-relay.js"

/** The formatter throws for this error, which the carrier makes in the middle of its end. */
const scenes: Record<string, { open: () => ReturnType<typeof websocket>; message: string }> = {
  websocket: { open: websocket, message: "ECONNRESET" },
  webtransport: {
    open: () => webtransport(undefined, true),
    message: "TCP carrier cleanup is unsettled",
  },
}
const { open, message } = scenes[process.argv.at(-1)!]!
const wire = open()
const stream = await wire.relay.connect(target, new AbortController().signal)
const [reader, writer] = [stream.readable.getReader(), stream.writable.getWriter()]
sendAnswer(wire)
await received(stream, answer.length)

const formatter = Error.prepareStackTrace
let hasThrown = false
Error.prepareStackTrace = (error) => {
  if (error.message !== message) return String(error)
  hasThrown = true
  throw new Error("the formatter is broken")
}
try {
  wire.end(Ending.TargetReset)
  const ended = await over(writer)
  const { bytes, end } = await rest(reader)
  const closing = await wire.relay.close().then(
    () => "closed",
    (error: Error) => error.message,
  )
  const isWhole = Buffer.compare(bytes, answer) === 0
  console.log(JSON.stringify({ hasThrown, isWhole, end, writer: ended, closing }))
} finally {
  Error.prepareStackTrace = formatter
}
