// Changes the shared tables as fast as it can, in random order, until somebody kills it.
import { Kernel, WaitFor } from "../kernel/kernel.ts"
import { MAX_FDS, P, signaled, WOULD_BLOCK } from "../kernel/layout.ts"

export interface CrashSetup {
  readonly shared: SharedArrayBuffer
  readonly worker: number
  /** One counter per Worker, to see that the others go on. */
  readonly progress: SharedArrayBuffer
  readonly seed: number
  /** Slow down inside updates, so that a kill often lands in one. */
  readonly linger: boolean
  readonly lockName?: string
}
const FEW_FDS = 24
const DATA = new Uint8Array(5000).fill(7)

function random(seed: number): (below: number) => number {
  let state = seed | 1
  return (below) => {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    return (state >>> 0) % below
  }
}

const COPY_BYTES = 70_000
/** Fills blocks without the lock, as a fork does with its memory, and checks that nobody else wrote there. */
function copyOut(kernel: Kernel, slot: number, slowly: boolean): void {
  const block = kernel.reserve(slot, COPY_BYTES)
  if (block < 0) return
  const data = kernel.data(block, COPY_BYTES)
  const until = performance.now() + (slowly ? 4 : 0)
  do data.fill(kernel.worker)
  while (performance.now() < until)
  const wrong = data.findIndex((byte) => byte !== kernel.worker)
  if (wrong >= 0) throw new Error(`Worker ${data[wrong]} wrote into a block of Worker ${kernel.worker}`)
  kernel.releaseBlocks(block, COPY_BYTES)
}

function churn({ shared, worker, progress, seed, linger }: CrashSetup): never {
  const kernel = new Kernel(shared, worker)
  const next = random(seed)
  const done = new Int32Array(progress)
  if (linger)
    kernel.chaos = () => {
      if (next(3) > 0) return
      const until = performance.now() + next(200) / 1000
      while (performance.now() < until);
    }
  const self = kernel.createHost(worker)
  const children: number[] = []
  const out = new Int32Array(2)
  const target = new Uint8Array(8192)
  for (;;) {
    const slot = children.length > 0 && next(2) ? children[next(children.length)]! : self
    const fd = next(FEW_FDS)
    const file = kernel.file(slot, fd)
    const action = next(10)
    if (action === 0) kernel.pipe(slot, next(2) === 1)
    if (action === 1) kernel.dup(slot, fd, next(FEW_FDS), next(2) === 1, next(2) === 1)
    if (action === 2 || action === 3) kernel.close(slot, fd)
    if (action === 4 && children.length < 4) {
      const child = kernel.fork(self)
      if (child >= 0) children.push(child)
    }
    if (action === 5 && children.length > 0) {
      const child = children.splice(next(children.length), 1)[0]!
      const pid = kernel.proc(child, P.Pid)
      kernel.end(child, signaled(9))
      if (kernel.wait(self, WaitFor.Pid, pid, true, out) === WOULD_BLOCK) throw new Error("ended child not collected")
      if (out[0] !== pid) throw new Error(`collected ${out[0]} instead of ${pid}`)
    }
    if (action === 6 && file >= 0 && kernel.fileWord(file, 0) === 2) kernel.writePipe(slot, file, DATA, 0, next(5000) + 1)
    if (action === 7 && file >= 0 && kernel.fileWord(file, 0) === 1) kernel.readPipe(slot, file, target, 0, next(8192) + 1)
    if (action === 8) copyOut(kernel, self, next(3) === 0)
    if (action === 9) kernel.prepareExec(slot)
    if (MAX_FDS < FEW_FDS) throw new Error("table too small")
    Atomics.add(done, worker, 1)
  }
}

if (typeof document === "undefined")
  self.onmessage = async ({ data }: MessageEvent<CrashSetup>) => {
    if (data.lockName) {
      // Held for the Worker's whole life. The browser gives it up once the Worker is really gone.
      await new Promise<void>((held) => {
        void navigator.locks.request(data.lockName!, () => {
          held()
          return new Promise(() => {})
        })
      })
    }
    self.postMessage("up")
    churn(data)
  }
