/** The calls for the graphics card come in a file of their own, which a program waits for. What runs while one of them waits. */
import { createHost } from "../processes.ts"
import { afterAll, expect, test } from "bun:test"
import { BLOCK } from "../../../kernel/abi/calls.ts"
import {
  type BlockingImport,
  Jspi,
  jspiPlacement,
  newSeat,
  parkPlacement,
} from "../../../kernel/abi/placement.ts"
import { EINVAL, EIO, ENODEV, Guest } from "../../../kernel/abi/wire.ts"
import type { Task } from "../../../kernel/worker/task/task.ts"
import * as calls from "../../../kernel/graphics/calls.ts"
import { gpuImports, loadGraphicsWith } from "../../../kernel/graphics/imports.ts"
import type { GraphicsRequest } from "../../../kernel/graphics/messages.ts"
import { page } from "../../../kernel/graphics/questions.ts"
import { makeWorld } from "../world.ts"
import { chooseForFile } from "../scene.ts"

await chooseForFile(afterAll)

type Load = Parameters<typeof loadGraphicsWith>[0]
const NO_FLAG = 1
/** What a program's dispatcher answers after a handler. */
const RAN = 1

const { kernel, guest, calls: kernelCalls } = makeWorld()

/** What the call `open` of a new process answers. Its flags are wrong, so the real one answers at once. */
function opener(slot = createHost(kernel)) {
  const seat = newSeat({ slot, pid: slot } as Task)
  const { call } = gpuImports(seat, guest, kernelCalls)["runtime_gpu.open"] as BlockingImport
  return { slot, open: () => call(NO_FLAG, 0, 0, 0, 0) }
}

// In this order: a Worker that has the file keeps it.
test("a Worker that loads no such file has no graphics card", () => {
  expect(opener().open()).toBe(-ENODEV)
})

test("a program hears that the file didn't come, and the next call asks for it again", async () => {
  const downloads: PromiseWithResolvers<typeof calls>[] = []
  const load: Load = () => {
    downloads.push(Promise.withResolvers())
    return downloads.at(-1)!.promise
  }
  loadGraphicsWith(load)
  const [first, second, killed] = [opener(), opener(), opener()]
  expect([first.open(), second.open(), killed.open()]).toEqual([BLOCK, BLOCK, BLOCK])
  expect(downloads.length).toBe(1)
  downloads[0]!.reject(new TypeError("Failed to fetch dynamically imported module"))
  await Bun.sleep(0)
  // Each that waited hears it once. The third was killed meanwhile and never asks.
  expect([first.open(), second.open()]).toEqual([-EIO, -EIO])
  // The next process in its row has asked for nothing so far.
  expect(opener(killed.slot).open()).toBe(BLOCK)
  expect(first.open()).toBe(BLOCK)
  expect(downloads.length).toBe(2)
  downloads[1]!.resolve(calls)
  await Bun.sleep(0)
  expect([first.open(), second.open(), opener().open()]).toEqual([-EINVAL, -EINVAL, -EINVAL])
  expect(downloads.length).toBe(2)
})

/** Makes the call `name` for a program with a signal that is due, and answers in which order things happened. */
async function withSignal(kind: "placement" | "parked", name: string, args: readonly unknown[]) {
  const did: string[] = []
  const slot = createHost(kernel)
  const seat = newSeat({ slot, pid: slot, deadline: Infinity } as Task)
  seat.dispatch = () => {
    did.push("handler")
    return RAN
  }
  const asked: GraphicsRequest[] = []
  page.postWith((message) => void asked.push(message))
  const wait = (): void => {
    did.push("wait")
    for (const request of asked.splice(0))
      if ("number" in request) page.hear({ graphics: -ENODEV, number: request.number })
  }
  const programCalls = {
    gone: () => false,
    spent: () => false,
    core: { toldHere: () => performance.now() },
    tick: () => 0,
    deliverable: () => !did.includes("handler"),
  } as unknown as Parameters<typeof jspiPlacement<Task>>[0]
  const spec = gpuImports(seat, guest, kernelCalls)[`runtime_gpu.${name}`] as BlockingImport
  const call = {
    placement: () =>
      Jspi.promising(jspiPlacement(programCalls, async () => wait()).blocking(seat, spec)) as (
        ...args: unknown[]
      ) => unknown,
    parked: () =>
      parkPlacement(programCalls, wait).blocking(seat, spec) as (...args: unknown[]) => unknown,
  }[kind]()
  did.push(`answers ${await call(...args)}`)
  return did
}
const [ID, AT, NOTHING, OUT] = [1, 64, 0, 8]
test.each([
  ["open", [0, OUT]],
  ["append", [ID, AT, NOTHING]],
  ["payload", [ID, AT, AT, NOTHING]],
  ["close", [ID]],
] as const)("no handler runs in the middle of %s", async (name, args) => {
  for (const kind of ["placement", "parked"] as const)
    expect(await withSignal(kind, name, args)).toEqual(["wait", `answers ${-ENODEV}`])
})
test("a handler runs while a program waits for replies", async () => {
  for (const kind of ["placement", "parked"] as const)
    expect((await withSignal(kind, "completions", [ID, AT, NOTHING, 0n, OUT]))[0]).toBe("handler")
})

const PAGE = 65536
const GIB = 2 ** 30
test("what a large program gives to the card and gets from it may be above 2 GiB", () => {
  const pages = (2 * GIB) / PAGE + 1
  const large = new Guest()
  large.bind(new WebAssembly.Memory({ initial: pages, maximum: pages, shared: true }))
  page.postWith(() => {})
  const answer = (name: string, args: readonly unknown[]): unknown => {
    const slot = createHost(kernel)
    const seat = newSeat({ slot, pid: slot } as Task)
    const spec = gpuImports(seat, large, kernelCalls)[`runtime_gpu.${name}`] as BlockingImport
    return (spec.call as (...args: readonly unknown[]) => unknown)(...args)
  }
  const LENGTH = 8
  // A program gives such an address as a negative number.
  const inside = (pages * PAGE - LENGTH) | 0
  const callsWith = (at: number) =>
    [
      ["open", [0, at]],
      ["append", [ID, at, LENGTH]],
      ["payload", [ID, at, AT, LENGTH]],
      ["payload", [ID, AT, at, LENGTH]],
      ["completions", [ID, at, LENGTH, 0n, OUT]],
      ["completions", [ID, AT, LENGTH, 0n, at]],
    ] as const
  // Each asks the page for the connection, once it has seen that its addresses are right.
  for (const [name, args] of callsWith(inside))
    expect([name, answer(name, args)]).toEqual([name, BLOCK])
  for (const [name, args] of callsWith(inside + LENGTH))
    expect([name, answer(name, args)]).toEqual([name, -EINVAL])
})
