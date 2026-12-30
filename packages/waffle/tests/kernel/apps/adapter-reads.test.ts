/** Count only the caller's reads. The Worker that runs lanes reads its own file when it needs to compile it. */
import { expect, test } from "bun:test"
import { sourceOf } from "../../../kernel/late/source.ts"
import { Errno, exited } from "../../../kernel/tables/layout.ts"
import { withSection } from "../../../kernel/worker/pack.ts"
import { HEADER_BYTES, I32, joined } from "../../../kernel/worker/wasm-code.ts"
import { auditKernel } from "../audit/kernel.ts"
import { adapt } from "../check.ts"
import { Files, type RustCore } from "../core.ts"
import { sceneOf } from "../scene.ts"
import { build } from "../worker/module.ts"
import { givesWorkers, type Lanes, type LanesOptions, openLanes } from "./lane-page.ts"
import { ending, execs, LARGE, spawns } from "./one-file/programs.ts"
import { ownCore } from "./own-core.ts"

const TARGET = "/go"
const CALLER = "/usr/bin/caller"
const HANG_MS = 60000

class Reads {
  bytes = 0
  calls = 0

  count(n: number | undefined): void {
    this.calls++
    if (n && n > 0) this.bytes += n
  }

  take() {
    const { bytes, calls } = this
    this.bytes = 0
    this.calls = 0
    return { bytes, calls }
  }
}

function counting(reads: Reads): LanesOptions {
  return {
    Files: class extends Files {
      override readAt(...given: Parameters<Files["readAt"]>) {
        const n = super.readAt(...given)
        reads.count(n)
        return n
      }
    },
    ...ownCore(
      (Base) =>
        class extends Base {
          override readProgram(...given: Parameters<RustCore["readProgram"]>) {
            const n = super.readProgram(...given)
            reads.count(n)
            return n
          }
        },
    ),
  }
}

/** A caller that scans to the imports has to read nearly the whole file. */
function padded(source: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> {
  const prefix = withSection(source.slice(0, HEADER_BYTES), "note", new Uint8Array(LARGE))
  return joined([prefix, source.subarray(HEADER_BYTES)])
}

const refused = build({
  imports: [{ module: "runtime_proc", name: "poll", params: [I32, I32, I32, I32], results: [I32] }],
  functions: [{ export: "_start", code: [] }],
})

/** Install new bytes under the same name. Neither a previous success nor a refusal can stand for them. */
async function checkVersion(
  lanes: Lanes,
  reads: Reads,
  source: Uint8Array<ArrayBuffer>,
  status: number,
  precompile = false,
) {
  const { host, vouched } = lanes
  const { root } = await sceneOf(host)
  const bytes = padded(source)
  vouched.add(await sourceOf(bytes), bytes.length)
  root.put(TARGET, bytes, 0o755)
  adapt(host.files, host.image, TARGET)
  const run = async () => {
    const pid = lanes.start(CALLER)
    expect(await lanes.ended()).toEqual([pid, exited(status)])
  }
  reads.take()
  if (precompile) await host.compileAhead(TARGET)
  else await run()
  const first = reads.take()
  expect(first.bytes).toBeGreaterThan(0)
  expect(first.bytes).toBeLessThanOrEqual(bytes.length)
  for (let round = 0; round < 2; round++) {
    await run()
    expect(reads.take()).toEqual({ calls: 0, bytes: 0 })
  }
}

for (const [name, caller] of Object.entries({ exec: execs(TARGET), spawn: spawns(TARGET) })) {
  test(
    `${name} checks each version of an adapted executable only once`,
    async () => {
      const reads = new Reads()
      const workers: Worker[] = []
      const lanes = await openLanes({ caller }, [], givesWorkers(workers), counting(reads))
      try {
        await checkVersion(lanes, reads, ending(7, 0), 7, true)
        await checkVersion(lanes, reads, ending(8, 0), 8)
        await checkVersion(lanes, reads, refused, Errno.NOEXEC)
        await checkVersion(lanes, reads, ending(9, 0), 9)
        await checkVersion(lanes, reads, refused, Errno.NOEXEC, true)
        expect(auditKernel(lanes.kernel)).toEqual([])
      } finally {
        lanes.close()
        for (const worker of workers) worker.terminate()
      }
    },
    HANG_MS,
  )
}
