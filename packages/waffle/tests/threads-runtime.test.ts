import { expect, test } from "bun:test"
import { pages } from "../memory/reservations.js"
import { inspectThreadSource } from "../memory/declarations.js"
import { guestModule, wait32 } from "./threads-guest-module.js"

const source = () =>
  guestModule({
    imports: [{ module: "wasi", name: "thread-spawn", params: [0x7f] }],
    initial: wait32(0),
  })
test("source declaration chooses native initial size and one compatible full ceiling", () => {
  expect(inspectThreadSource(source())).toEqual({
    initialPages: pages(2),
    actualMaximumPages: pages(512),
    sourceMaximumPages: pages(512),
  })
  expect(inspectThreadSource(guestModule())).toBeUndefined()
  expect(() =>
    inspectThreadSource(
      guestModule({ imports: [{ module: "wasi", name: "thread-spawn", params: [0x7e] }] }),
    ),
  ).toThrow("signature")
})
