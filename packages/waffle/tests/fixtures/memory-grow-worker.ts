export {}

declare const self: Worker

export interface GrowRequest {
  readonly memory: WebAssembly.Memory
  readonly pages: number
  /** How often to add `pages`, one growth right after the other. */
  readonly times?: number
}

self.onmessage = (event: MessageEvent<GrowRequest>) => {
  const { memory, pages, times = 1 } = event.data
  const previous = memory.grow(pages)
  new Uint8Array(memory.buffer)[previous * 65536] = 42
  for (let grown = 1; grown < times; grown++) memory.grow(pages)
  self.postMessage(previous)
}
