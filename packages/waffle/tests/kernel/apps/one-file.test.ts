/** A start runs the file that it has looked at, whatever others do with names and files meanwhile. */
import { afterAll, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import type { HostOptions } from "../../../kernel/worker/options.ts"
import type { SuspendHost } from "../../../kernel/worker/suspend-host.ts"
import { I32 } from "../../../kernel/worker/wasm-code.ts"
import { bootWith } from "../check.ts"
import { endApp, exited, Files, ROOT_INO, Signal } from "../core.ts"
import { SCRATCH } from "../places.ts"
import { build, call, constant, type Import } from "../worker/module.ts"
import { pageOn } from "./page.ts"

const HANG_MS = 20_000
const RUNNABLE = 0o755
/** The Worker of another process, whose files and names these are too. */
const OTHER_WORKER = 3
/** A program of the image that is larger than 256 KiB is not compiled at once, so somebody can end its first start. */
const LARGE = 300 * 1024
const EXIT: Import = {
  module: "wasi_snapshot_preview1",
  name: "proc_exit",
  params: [I32],
  results: [],
}
/** Ends with this status. */
const ending = (status: number, padding = 0): Uint8Array<ArrayBuffer> =>
  build({
    imports: [EXIT],
    functions: [{ code: constant(status).concat(call(0)), export: "_start" }],
    customs: [["padding", new Uint8Array(padding)]],
  })
const [SYSTEM, OTHER] = [10, 20]

const folder = await mkdtemp(`${SCRATCH}/kernel-one-file-`)
afterAll(() => rm(folder, { recursive: true }))
await Bun.write(`${folder}/system.wasm`, ending(SYSTEM, LARGE))

const boot = (options: Partial<HostOptions> = {}): Promise<SuspendHost> =>
  bootWith(
    [{ id: "system", path: "/usr/bin/system", aliases: [] }],
    (id) => `${folder}/${id}.wasm`,
    undefined,
    { diagnostic: () => {}, ...options },
  )
/** What another process does with the files. */
const otherFiles = ({ kernel }: SuspendHost): Files =>
  new Files(kernel.memory, kernel.at, OTHER_WORKER)

test(
  "a copy of a system program whose first start was killed is compared with that program again",
  async () => {
    const { promise: isAsked, resolve } = Promise.withResolvers<void>()
    const compile = (): Promise<never> => (resolve(), new Promise(() => {}))
    const host = await boot({ compile })
    const { start, ended, kernel } = pageOn(host)
    host.files.makeDirs("/work")
    host.files.putNow("/work/copy", ending(SYSTEM, LARGE), RUNNABLE)
    const { image } = host
    let compared = 0
    const indexOf = image.indexOf.bind(image)
    image.indexOf = (bytes) => (compared++, indexOf(bytes))

    const pid = start("/work/copy")
    await isAsked
    endApp(kernel, pid, Signal.KILL)
    expect(await ended()).toEqual([pid, Signal.KILL])
    expect(compared).toBe(1)

    start("/work/copy")
    while (compared === 1) await Bun.sleep(1)
    expect(compared).toBe(2)
  },
  HANG_MS,
)
