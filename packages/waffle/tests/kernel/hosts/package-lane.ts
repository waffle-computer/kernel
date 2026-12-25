/** A program with JavaScript of its own, in the Workers that the package ships for it. */
import { SystemImage } from "../../../kernel/late/system-image.ts"
import { exitOf } from "../../../kernel/page/own/exits.ts"
import { Notices } from "../../../kernel/page/own/notices.ts"
import type { PipePair } from "../../../kernel/core.ts"
import { PageProcess } from "../../../kernel/page/own/process.ts"
import { System } from "../../../kernel/page/system.ts"
import type { Printed } from "./package-page.ts"

const PROGRAM = "jsguest"
const RUNNER = "/runner.js"
const MOST_BYTES = 4096

async function runIn(system: System, script: string): Promise<Omit<Printed, "err">> {
  const { kernel, files } = system
  const notices = new Notices(kernel.words)
  const { signal } = new AbortController()
  const image = new SystemImage(system.image)
  const process = await PageProcess.open(kernel, files, image, notices, { signal, ending: signal })
  try {
    const [[none, input], [read, write]] = (await process.pipes(2)) as [PipePair, PipePair]
    const path = `/usr/bin/${PROGRAM}`
    const argv = [PROGRAM, "-e", script]
    const descriptors = [none, write, write] as const
    const plan = { path, argv, env: {}, cwd: "/", descriptors }
    const program = (await process.start(plan, signal))!
    for (const fd of [none, input, write]) await process.close(fd)
    const bytes = await process.take(read, MOST_BYTES)
    const { status } = exitOf(await program.over)
    return { out: new TextDecoder().decode(bytes), status }
  } finally {
    await process.stop()
    notices.stop()
  }
}
/** Ends with how often the page was asked for the program's Worker, when it is one that the page names. */
export async function runInLane(
  script: string,
  isNamed: boolean,
): Promise<Omit<Printed, "err"> & { readonly named: number }> {
  let named = 0
  const runner = (): Worker => {
    named++
    return new Worker(RUNNER, { type: "module" })
  }
  const system = await System.boot({
    guests: [PROGRAM],
    host: { lanes: [PROGRAM], adapters: { [PROGRAM]: "/adapter.js" } },
    sources: isNamed ? { runner } : {},
  })
  try {
    return { ...(await runIn(system, script)), named }
  } finally {
    await system.stop()
  }
}
