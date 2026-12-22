// Nothing of the kernel here: Workers that make Wasm memories, and sleep in between.
export interface StallSetup {
  /** One counter per Worker, then one wake word per Worker. */
  readonly shared: SharedArrayBuffer
  readonly worker: number
  readonly workers: number
  /** Memories made per turn, before the Worker wakes the next one and sleeps. */
  readonly perTurn: number
  readonly pages: number
  /** Several rings run side by side: Worker n wakes worker n + rings. */
  readonly rings: number
  /** Sleep at most this long at a time, with a small allocation in between. 0 sleeps until woken. */
  readonly napMs: number
}
export const TOUCHED = 64 << 10

let kept: ArrayBuffer | undefined
export const last = () => kept

function sleep(words: Int32Array, at: number, napMs: number): void {
  if (napMs === 0) return void Atomics.wait(words, at, 0)
  while (Atomics.wait(words, at, 0, napMs) === "timed-out") kept = new ArrayBuffer(1024)
}

function ring({ shared, worker, workers, perTurn, pages, rings, napMs }: StallSetup): never {
  const words = new Int32Array(shared)
  const mine = workers + worker
  const next = workers + ((worker + rings) % workers)
  for (;;) {
    sleep(words, mine, napMs)
    Atomics.store(words, mine, 0)
    for (let i = 0; i < perTurn; i++) {
      new Uint8Array(new WebAssembly.Memory({ initial: pages, maximum: 65536 }).buffer, 0, TOUCHED).fill(1)
      Atomics.add(words, worker, 1)
    }
    Atomics.store(words, next, 1)
    Atomics.notify(words, next)
  }
}

if (typeof document === "undefined") self.onmessage = ({ data }: MessageEvent<StallSetup>) => ring(data)
