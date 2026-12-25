/** The end of a booted terminal, step by step, also when one of the steps fails. */
import { expect, test } from "bun:test"
import { BootedTerminals } from "../../../../../kernel/page/api/boot/terminals.ts"
import type { Page } from "../../../../../kernel/page/api/page.ts"
import { Ending } from "../../../../../kernel/page/own/ending.ts"

const SIZE = { rows: 24, cols: 80 }
type Bytes = Uint8Array<ArrayBuffer>
interface Steps {
  read(): Promise<Bytes | undefined>
  drain(): Promise<readonly Bytes[]>
}
/** A terminal whose screen does what a test says. `closed` counts how often that was closed, and `spoken` how often it said that a program has printed something. */
function open({ read, drain }: Steps) {
  const counted = { closed: 0, spoken: 0 }
  const close = (): void => void counted.closed++
  const screen = { terminal: 0, read, close, typed: () => {}, resize: () => {} }
  const process = {
    terminals: async () => ({ open: async () => screen, drain }),
    hasSpoken: () => void counted.spoken++,
  }
  const page = { ending: new Ending(), started: Promise.resolve({ process }) }
  const { handle } = new BootedTerminals(page as unknown as Page).add(SIZE)
  return { terminal: handle, counted }
}
const never = (): Promise<never> => new Promise(() => {})

test("bytes that were on their way to a reader come before the rest", async () => {
  const early = Promise.withResolvers<Bytes>()
  const { terminal, counted } = open({
    read: () => early.promise,
    drain: async () => {
      setTimeout(() => early.resolve(Uint8Array.of(1)), 1)
      return [Uint8Array.of(2), Uint8Array.of(3)]
    },
  })
  const reader = terminal.output.getReader()
  const first = reader.read()
  await terminal.ready
  expect(counted.spoken).toBe(0)
  await terminal.closeAndDrain()
  expect((await first).value).toEqual(Uint8Array.of(1))
  expect(counted.spoken).toBe(1)
  expect((await reader.read()).value).toEqual(Uint8Array.of(2))
  expect((await reader.read()).value).toEqual(Uint8Array.of(3))
  expect((await reader.read()).done).toBe(true)
})
test("a terminal whose read failed is still drained and closed", async () => {
  const { terminal, counted } = open({
    read: () => Promise.reject(new Error("read failed")),
    drain: async () => [Uint8Array.of(1)],
  })
  await expect(terminal.output.getReader().read()).rejects.toThrow("read failed")
  await terminal.closeAndDrain()
  expect(counted.closed).toBe(1)
})
test("a terminal whose drain failed says so to all who asked, and is closed", async () => {
  const { terminal, counted } = open({
    read: never,
    drain: () => Promise.reject(new Error("drain failed")),
  })
  const read = terminal.output.getReader().read().catch(String)
  await terminal.ready
  await expect(terminal.closeAndDrain()).rejects.toThrow("drain failed")
  await expect(terminal.closeAndDrain()).rejects.toThrow("drain failed")
  expect(await read).toBe("Error: drain failed")
  expect(counted.closed).toBe(1)
})
