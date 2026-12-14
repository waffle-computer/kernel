import { attachPipeEndpoint, type PipeEndpointHandle } from "../../proc/pipes.js"

interface Participant {
  handle: PipeEndpointHandle
  gate: Int32Array
  first: number
  rounds: number
}

self.onmessage = ({ data }: MessageEvent<Participant>) => {
  const { handle, gate, first, rounds } = data
  const endpoint = attachPipeEndpoint(handle, { sharedDirectoryWake: true })
  const words = new Uint32Array(32)
  const chunks = [new Uint8Array(words.buffer)]
  const received: number[] = []
  self.postMessage("ready")
  Atomics.wait(gate, 0, 0)
  for (let i = 0; i < rounds; i++) {
    if (handle.mode === "write") {
      words.fill(first + i)
      if (endpoint.write(chunks) !== words.byteLength) throw new Error("short pipe write")
      continue
    }
    if (endpoint.read(chunks) !== words.byteLength) throw new Error("short pipe read")
    if (!words.every((word) => word === words[0])) throw new Error("torn pipe payload")
    received.push(words[0]!)
  }
  self.postMessage(received)
}
