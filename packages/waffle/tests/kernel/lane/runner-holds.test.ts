/**
 * A runner copies no bytes of a mapped file. The kernel relies on that: when a runner is gone, it calls no copy half done, and `Busy`
 * names Workers of the kernel only. Whoever lets a runner make such copies has to name it in `Busy` first, and `runner_gone` has to
 * say Torn before it lets go of that.
 *
 * These look at what a runner is given and which calls its lane has. They don't see bytes that new code of its own copies through an
 * ordinary read or write, nor what comes behind a cast or in a message without a type.
 */
import { readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { expect, expectTypeOf, test } from "bun:test"
import type { ToWaiting } from "../../../kernel/lane/lane-host.ts"
import type { ToRunner } from "../../../kernel/lane/messages.ts"
import { SHAPES } from "../../../kernel/lane/shapes.ts"

/** What brings bytes that others have too, or could bring more of it later. */
type Carrier =
  | SharedArrayBuffer
  | ArrayBuffer
  | ArrayBufferView
  | WebAssembly.Memory
  | MessagePort
  // Only so that nothing hides in one.
  | ReadonlyMap<unknown, unknown>
  | ReadonlySet<unknown>
type Plain = string | number | bigint | boolean | symbol | null | undefined
/** Where a message has a carrier, or something of which nobody knows what it is. */
type Carried<Message, At extends string = ""> = unknown extends Message ? At : InEach<Message, At>
type InEach<Message, At extends string> = Message extends Carrier
  ? At
  : Message extends Plain
    ? never
    : InParts<Message, At>
type InParts<Message, At extends string> = Message extends readonly (infer Each)[]
  ? Carried<Each, `${At}[]`>
  : {
      [Key in keyof Message & string]-?: Carried<Message[Key], `${At}.${Key}`>
    }[keyof Message & string]

test("a runner gets no bytes of a file but through its lane", () => {
  expectTypeOf<Carried<ToRunner | ToWaiting>>().toEqualTypeOf<
    | ".lane.control"
    | ".lane.window"
    | ".lane.bell"
    // From the Worker that answers its lane, with `ToWaiting`, and for its adapter from the page.
    | ".port"
    // Copies of its own.
    | ".argv.bytes"
    | ".environ.bytes"
  >()
})

test("a runner has none of the code that exchanges mapped files", async () => {
  const { success, metafile, logs } = await Bun.build({
    entrypoints: [fileURLToPath(new URL("../../../kernel/lane/runner.ts", import.meta.url))],
    metafile: true,
    target: "browser",
  })
  if (!success || !metafile) throw new Error(logs.map(({ message }) => message).join("\n"))
  const inputs = Object.keys(metafile.inputs)
  expect(inputs.some((path) => path.endsWith("kernel/lane/caller.ts"))).toBe(true)
  expect(inputs.filter((path) => path.includes("kernel/shared-memory/"))).toEqual([])
})

test("no call of a lane is about mapped files", async () => {
  const bridge = new URL("../../../../../crates/kernel/bridge/src/mappings.rs", import.meta.url)
  const names = Array.from(
    (await readFile(bridge, "utf8")).matchAll(/export_name = "([^"]+)"/g),
    ([, name]) => name!,
  )
  expect(names).toContain("runtime_fs.mmap_shared")
  // The Worker that answers a lane gives out nothing else through its window.
  expect(names.filter((name) => SHAPES.has(name))).toEqual([])
})
