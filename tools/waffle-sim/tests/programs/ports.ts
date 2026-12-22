/** Two sides that talk over ports they were handed. */
const received: unknown[] = []
const ports: MessagePort[] = []

export function listen(port: MessagePort): void {
  port.onmessage = (event: MessageEvent) => {
    received.push(event.data)
    for (const moved of event.ports) {
      ports.push(moved)
      moved.onmessage = ({ data }: MessageEvent) =>
        received.push(["moved", ports.indexOf(moved), data])
    }
  }
}

export function post(port: MessagePort, message: unknown, transfer: Transferable[] = []): void {
  port.postMessage(message, transfer)
}

export function postNumbers(port: MessagePort, count: number): void {
  for (let index = 0; index < count; index += 1) port.postMessage(index)
}

/** Send both far ends of two new channels in one message, with messages already waiting in them. */
export function sendTwoPorts(port: MessagePort): void {
  const first = new MessageChannel()
  const second = new MessageChannel()
  first.port1.postMessage("first, before the move")
  second.port1.postMessage("second, before the move")
  port.postMessage({ first: first.port2, second: second.port2 }, [first.port2, second.port2])
  first.port1.postMessage("first, after the move")
  second.port1.postMessage("second, after the move")
}

type FailedSend = { readonly error: string; readonly bytesLeft: number }

/** A send that must fail, beside a buffer and a port that must stay usable. */
export function failSend(
  port: MessagePort,
  kind: "function" | "duplicate" | "unlisted" | "memory",
): FailedSend {
  const bytes = new Uint8Array([1, 2, 3])
  const channel = new MessageChannel()
  const unlisted = new MessageChannel()
  const message = { bytes, moved: channel.port2, extra: undefined as unknown }
  if (kind === "function") message.extra = () => undefined
  if (kind === "unlisted") message.extra = unlisted.port1
  const transfer: Transferable[] = [bytes.buffer, channel.port2]
  if (kind === "duplicate") transfer.push(bytes.buffer)
  if (kind === "memory") transfer.push(new WebAssembly.Memory({ initial: 1 }).buffer)
  let error = "none"
  try {
    port.postMessage(message, transfer)
  } catch (cause) {
    error = (cause as DOMException).name
  }
  listen(channel.port2)
  channel.port1.postMessage(`still connected after ${kind}`)
  return { error, bytesLeft: bytes.byteLength }
}

export function sendMovedTwice(port: MessagePort): string {
  const channel = new MessageChannel()
  port.postMessage(channel.port1, [channel.port1])
  try {
    port.postMessage(channel.port1, [channel.port1])
    return "none"
  } catch (cause) {
    return (cause as DOMException).name
  }
}

export function sendBuffer(port: MessagePort): number {
  const bytes = new Uint8Array([9, 8, 7, 6])
  port.postMessage(bytes.subarray(1, 3), [bytes.buffer])
  return bytes.byteLength
}

export function messages(): readonly unknown[] {
  return received
}

/** Send one end of a new channel, and keep the other. */
export function sendPort(port: MessagePort): MessagePort {
  const channel = new MessageChannel()
  port.postMessage("a port", [channel.port2])
  return channel.port1
}

/** From now on the port that arrived last fails on every message. */
export function breakMoved(): void {
  ports.at(-1)!.onmessage = () => {
    throw new Error("the handler broke")
  }
}
