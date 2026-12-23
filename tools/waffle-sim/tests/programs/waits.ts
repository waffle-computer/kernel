/** Waits on shared memory that arrived over a port. */
interface Outcome {
  readonly result: string
  readonly at: number
}

type WaitAsync = (
  view: Int32Array,
  index: number,
  expected: number,
  timeout?: number,
) => { readonly async: boolean; readonly value: string | Promise<string> }

const waitAsync = (Atomics as unknown as { waitAsync: WaitAsync }).waitAsync
let words: Int32Array | undefined

/** Keep the view the next message carries. */
export function receiveWords(port: MessagePort): void {
  port.onmessage = ({ data }: MessageEvent) => {
    words = data as Int32Array
  }
}

export function sendWords(port: MessagePort, view: Int32Array): void {
  port.postMessage(view)
}

export function hasWords(buffer: SharedArrayBuffer): boolean {
  return words?.buffer === buffer
}

export async function wait(index: number, expected: number, timeout?: number): Promise<Outcome> {
  const answer = waitAsync(words!, index, expected, timeout)
  return { result: await answer.value, at: performance.now() }
}

export function waitNow(index: number, expected: number, timeout?: number) {
  const { async, value } = waitAsync(words!, index, expected, timeout)
  return { async, value: async ? "pending" : value }
}

export function storeAndNotify(view: Int32Array, index: number, value: number): number {
  Atomics.store(view, index, value)
  return Atomics.notify(view, index)
}

export function block(view: Int32Array): void {
  Atomics.wait(view, 0, 0, 1)
}
