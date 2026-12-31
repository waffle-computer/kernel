/** The count of turns itself, in orders that a real Worker would have to get wrong. */
import { expect, test } from "bun:test"
import { BLOCK } from "../../../kernel/abi/calls.ts"
import { MAIN_THREAD } from "../../../kernel/tables/layout.ts"
import { makeTask, type Task } from "../../../kernel/worker/task/task.ts"
import { type PassedOver, Watch, type Watched } from "./passed-over.ts"

const PER_TURN = 4
const MANY = 16

/** A Worker without programs. The test says who has a slice, who gives way and who goes on. */
class Order {
  readonly watch = new Watch(PER_TURN)
  private readonly going = new Map<Task, () => void>()
  private hasTime = true
  private tasks = 0
  readonly host: Watched = {
    tick: (p) => {
      if (this.hasTime) return 0
      p.yielding = true
      return BLOCK
    },
    wait: (p) => {
      p.yielding = false
      return new Promise((resolve) => void this.going.set(p, resolve))
    },
    kernel: { changes: { fallsAsleep: () => {} } },
  }
  readonly stop = this.watch.begin(this.host)

  tasksOf(count: number): Task[] {
    return Array.from({ length: count }, () => {
      const number = ++this.tasks
      return makeTask(number, number, number, MAIN_THREAD)
    })
  }
  /** It finds no time left. */
  async comes(...all: readonly Task[]): Promise<void> {
    this.hasTime = false
    for (const p of all) {
      this.host.tick(p)
      void this.host.wait(p)
    }
    this.hasTime = true
    await Promise.resolve()
  }
  async usesUp(...all: readonly Task[]): Promise<void> {
    for (const p of all) {
      this.host.tick(p)
      await this.comes(p)
    }
  }
  async goOn(...all: readonly Task[]): Promise<void> {
    for (const p of all) this.going.get(p)!()
    await Promise.resolve()
  }
}
async function counted(
  work: (order: Order, many: readonly Task[]) => Promise<void>,
): Promise<PassedOver> {
  const order = new Order()
  const many = order.tasksOf(MANY)
  await order.usesUp(...many)
  await work(order, many)
  return order.watch.counted()
}

test("the first slices count of those that stood in line before anybody waited", async () => {
  const { most, wrong, known } = await counted(async (order, many) => {
    const [first, ...others] = order.tasksOf(5) as [Task, ...Task[]]
    await order.comes(first)
    await order.goOn(...many.slice(0, 2 * PER_TURN))
    await order.goOn(first)
    // Everything after that is as it should be.
    await order.usesUp(...many.slice(0, 2 * PER_TURN))
    await order.comes(...others)
    await order.goOn(...many.slice(2 * PER_TURN, 3 * PER_TURN))
    await order.goOn(...others)
  })
  expect(most).toEqual({ slices: 2 * PER_TURN, ahead: 0 })
  expect(wrong).toEqual([most])
  expect(known).toHaveLength(5)
})
for (const [slices, isWrong] of [
  [PER_TURN, false],
  [2 * PER_TURN, true],
] as const) {
  test(`${slices} slices are ${isWrong ? "too many" : "right"} after four that have just used one up`, async () => {
    const { most, wrong } = await counted(async (order, many) => {
      await order.usesUp(...order.tasksOf(PER_TURN))
      const [last] = order.tasksOf(1) as [Task]
      await order.comes(last)
      await order.goOn(...many.slice(0, slices))
      await order.goOn(last)
    })
    expect(most).toEqual({ slices, ahead: 0 })
    expect(wrong).toHaveLength(Number(isWrong))
  })
  test(`${PER_TURN + slices} slices are ${isWrong ? "too many" : "right"} after four that have waited`, async () => {
    const { most, wrong } = await counted(async (order, many) => {
      const waited = order.tasksOf(PER_TURN)
      const [last] = order.tasksOf(1) as [Task]
      await order.comes(...waited, last)
      await order.goOn(...many.slice(0, PER_TURN))
      await order.goOn(...waited)
      await order.goOn(...many.slice(PER_TURN, PER_TURN + slices))
      await order.goOn(last)
    })
    expect(most).toEqual({ slices: PER_TURN + slices, ahead: PER_TURN })
    expect(wrong).toHaveLength(Number(isWrong))
  })
}
test("whoever was told to go on just before does not stand ahead", async () => {
  const { most, wrong } = await counted(async (order, many) => {
    const waited = order.tasksOf(PER_TURN)
    const [last] = order.tasksOf(1) as [Task]
    await order.comes(...waited)
    const goesOn = order.goOn(...waited)
    await Promise.all([goesOn, order.comes(last)])
    await order.goOn(...many.slice(0, 2 * PER_TURN))
    await order.goOn(last)
  })
  expect(most).toEqual({ slices: 2 * PER_TURN, ahead: 0 })
  expect(wrong).toHaveLength(1)
})
test("nothing is said of a program that may stand in either line, but it does not hide what the next one sees", async () => {
  const { known, unsure, wrong } = await counted(async (order, many) => {
    const [forks, behind] = order.tasksOf(2) as [Task, Task]
    await order.usesUp(forks)
    await order.goOn(forks)
    await order.comes(forks, behind)
    await order.goOn(...many)
    await order.goOn(forks, behind)
  })
  expect({ known: known.length, unsure }).toEqual({ known: 1, unsure: 1 })
  expect(wrong).toEqual([{ slices: MANY, ahead: 1 }])
})
for (const [slices, isWrong] of [
  [2 * PER_TURN, false],
  [2 * PER_TURN + 1, true],
] as const) {
  test(`${slices} slices are ${isWrong ? "too many" : "right"} after three that have waited and one that may have`, async () => {
    const { most, wrong } = await counted(async (order, many) => {
      const [forks, last, ...waited] = order.tasksOf(PER_TURN + 1) as [Task, Task, ...Task[]]
      await order.usesUp(forks)
      await order.goOn(forks)
      await order.comes(...waited, forks, last)
      await order.goOn(...many.slice(0, PER_TURN))
      await order.goOn(...waited, forks)
      await order.goOn(...many.slice(PER_TURN, slices))
      await order.goOn(last)
    })
    expect(most).toEqual({ slices, ahead: PER_TURN })
    expect(wrong).toHaveLength(Number(isWrong))
  })
}
test("a program that has slept since its slice has waited", async () => {
  const { known, unsure } = await counted(async (order) => {
    const [sleeps] = order.tasksOf(1) as [Task]
    await order.usesUp(sleeps)
    await order.goOn(sleeps)
    order.host.kernel.changes.fallsAsleep(sleeps.slot, 0)
    await order.comes(sleeps)
    await order.goOn(sleeps)
  })
  expect({ known: known.length, unsure }).toEqual({ known: 1, unsure: 0 })
})
test("the Worker is as it was afterwards", () => {
  const order = new Order()
  order.stop()
  const { tick, wait, kernel } = order.host
  const { changes } = kernel
  const { fallsAsleep } = changes
  new Watch(PER_TURN).begin(order.host)()
  expect([order.host.tick, order.host.wait, changes.fallsAsleep]).toEqual([tick, wait, fallsAsleep])
})
