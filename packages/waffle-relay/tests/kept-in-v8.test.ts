// What a program keeps of an ended connection must not keep its receive buffer. V8 and JavaScriptCore
// differ here, and Bun has the latter, so this runs in Node.
import { expect, test } from "bun:test"

const HANG_CAP_MS = 60_000

const program = await Bun.build({
  entrypoints: [`${import.meta.dir}/kept-in-v8.ts`],
  target: "node",
}).then(({ outputs }) => outputs[0]!.text())

async function inNode(scene: string): Promise<unknown> {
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
      expect(await inNode(`results over ${carrier}`)).toEqual({ left: 0, kept: ["ECONNRESET"] })
    },
    HANG_CAP_MS,
  )

test.concurrent(
  "webtransport: a kept connector that failed to clean up holds no answer once its session is closed",
  async () => {
    expect(await inNode("connector")).toEqual({
      left: 0,
      kept: ["ECONNRESET", "TCP carrier cleanup is unsettled", "webtransport"],
    })
  },
  HANG_CAP_MS,
)
