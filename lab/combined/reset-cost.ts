/** What it costs to put an instance back, in parts, beside a new one. Runs in a Worker of the page. */
import type { Host } from "./host.ts"
import { type Image, PAGE } from "../../packages/waffle/kernel/worker/program.ts"

/** About what a small command writes: its stack, its variables and a page of heap. */
const STACK_BYTES = 6000
const DATA_BYTES = 2000
const BATCH = 20

export interface ResetCost {
  readonly name: string
  readonly pages: number
  readonly stackKiB: number
  readonly dataKiB: number
  /** Microseconds, one per batch. */
  readonly fresh: readonly number[]
  readonly stack: readonly number[]
  readonly data: readonly number[]
  readonly heap: readonly number[]
  readonly globals: readonly number[]
}

function dirty({ place: { guest }, program: { first } }: Image): void {
  const { bytes } = guest
  const top = first.from || bytes.length
  bytes.fill(1, Math.max(0, top - STACK_BYTES), top)
  bytes.fill(1, first.from, first.from + Math.min(DATA_BYTES, first.bytes.length))
  bytes.fill(1, first.pages * PAGE - 100, first.pages * PAGE)
}
function time(images: readonly Image[], part: (image: Image) => void): number {
  const started = performance.now()
  for (const image of images) part(image)
  return ((performance.now() - started) * 1000) / images.length
}

export async function resetCost(host: Host, name: string, batches: number): Promise<ResetCost> {
  const program = await host.programFor(name)
  const { first } = program
  const end = first.from + first.bytes.length
  const cost = { name, pages: first.pages, stackKiB: first.from / 1024, dataKiB: first.bytes.length / 1024, fresh: [] as number[], stack: [] as number[], data: [] as number[], heap: [] as number[], globals: [] as number[] }
  for (let batch = 0; batch < batches; batch++) {
    // The memories of the batch before are garbage, and Chromium has a limit.
    if (batch % 2 === 0) await new Promise((resolve) => setTimeout(resolve, 50))
    const images: Image[] = []
    const made = performance.now()
    for (let i = 0; i < (first.pages > 100 ? 4 : BATCH); i++) images.push(host.instances.untracked(program))
    for (const image of images) dirty(image)
    cost.fresh.push(((performance.now() - made) * 1000) / images.length)
    for (let again = 0; again < 5; again++) {
      cost.globals.push(time(images, ({ exports }) => void exports.__waffle_reset()))
      cost.stack.push(time(images, ({ exports }) => exports.__waffle_clear(0, first.from)))
      cost.data.push(time(images, ({ place }) => place.guest.bytes.set(first.bytes, first.from)))
      cost.heap.push(time(images, ({ exports }) => exports.__waffle_clear(end, first.pages * PAGE)))
      for (const image of images) dirty(image)
    }
  }
  return cost
}
