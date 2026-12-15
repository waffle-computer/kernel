import type { LocalSocketEvent, RuntimeLocalListener } from "../../browser/net/local-listener.js"
import type { Runtime } from "../../runtime.js"

const dec = new TextDecoder()

export interface LocalListenerSession {
  readonly listener: RuntimeLocalListener
  nextEvent(): Promise<LocalSocketEvent>
  close(): Promise<void>
}

export function attachLocalListenerQueue(listener: RuntimeLocalListener): {
  nextEvent(): Promise<LocalSocketEvent>
} {
  const queue: LocalSocketEvent[] = []
  const waiters: ((ev: LocalSocketEvent) => void)[] = []
  listener.port.onmessage = ({ data }: MessageEvent<LocalSocketEvent>) => {
    const waiting = waiters.shift()
    if (waiting) waiting(data)
    else queue.push(data)
  }
  return {
    nextEvent: () =>
      queue.length
        ? Promise.resolve(queue.shift()!)
        : new Promise<LocalSocketEvent>((resolve) => waiters.push(resolve)),
  }
}

export async function openLocalServiceSession(
  runtime: Runtime,
  name = "service",
): Promise<LocalListenerSession> {
  const dir = await runtime.filesystem.directoryHandle("/")
  let listener: RuntimeLocalListener
  try {
    const network = await runtime.network()
    listener = await network.listenLocal({
      directory: dir.handle,
      name,
      credentials: { pid: 0, uid: 1000, gid: 1000 },
    })
  } finally {
    dir.release()
  }
  const { nextEvent } = attachLocalListenerQueue(listener)
  return {
    listener,
    nextEvent,
    async close() {
      await listener.close()
      listener.port.close()
    },
  }
}

export function decodeMemfdReceiverFrame(stdout: Uint8Array): {
  readonly readlink: string
  readonly body: Uint8Array
} {
  const view = new DataView(stdout.buffer, stdout.byteOffset, stdout.byteLength)
  const linkLen = view.getUint32(0, true)
  return {
    readlink: dec.decode(stdout.subarray(4, 4 + linkLen)),
    body: stdout.subarray(4 + linkLen),
  }
}
