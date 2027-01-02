// What a program keeps of an ended connection must not keep its receive buffer, and its own stack
// formatter must not stop an end. Both are about V8, which Bun doesn't have, so this runs in Node.
import { expect, test } from "bun:test"

const HANG_CAP_MS = 60_000

const bundle = (file: string) =>
  Bun.build({ entrypoints: [`${import.meta.dir}/${file}`], target: "node" }).then(({ outputs }) =>
    outputs[0]!.text(),
  )
const keeping = await bundle("kept-in-v8.ts")
const formatting = await bundle("formatter-in-v8.ts")

async function inNode(program: string, scene: string): Promise<unknown> {
  const node = Bun.spawn(["node", "--expose-gc", "--input-type=module", "-", scene], {
    stdin: new Blob([program]),
    stderr: "inherit",
    timeout: HANG_CAP_MS,
  })
  return new Response(node.stdout).json()
}

for (const carrier of ["websocket", "webtransport"])
  test.concurrent(
    `${carrier}: the kept errors of refused uploads hold none of their answers`,
    async () => {
      expect(await inNode(keeping, `results over ${carrier}`)).toEqual({
        left: 0,
        kept: ["ECONNRESET"],
      })
    },
    HANG_CAP_MS,
  )

test.concurrent(
  "webtransport: a kept connector that failed to clean up holds no answer once its session is closed",
  async () => {
    expect(await inNode(keeping, "connector")).toEqual({
      left: 0,
      kept: ["ECONNRESET", "TCP carrier cleanup is unsettled", "webtransport"],
    })
  },
  HANG_CAP_MS,
)

for (const [carrier, closing] of Object.entries({
  websocket: "closed",
  webtransport: "TCP carrier cleanup is unsettled",
}))
  test.concurrent(
    `${carrier}: a connection ends although the program's stack formatter throws`,
    async () => {
      expect(await inNode(formatting, carrier)).toEqual({
        hasThrown: true,
        isWhole: true,
        end: "ECONNRESET",
        writer: "ECONNRESET",
        closing,
      })
    },
    HANG_CAP_MS,
  )
