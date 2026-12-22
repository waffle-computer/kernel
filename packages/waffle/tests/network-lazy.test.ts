import { fileURLToPath } from "node:url"
import { expect, setDefaultTimeout, test } from "bun:test"
import { splitGraph } from "../tooling/runtime-size.ts"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts"

setDefaultTimeout(SUBPROCESS_TEST_MS)

test("a page loads the network only with its first runtime.network() call", async () => {
  const graph = await splitGraph(["index.ts"])
  const engine = /^browser\/net\/(?:namespace|loopback-socket|datagram-port|runtime|helper)\.ts$/
  const inputs = (dynamicImports: readonly string[]) =>
    Array.from(graph.flowChunks(dynamicImports)).flatMap(graph.inputs)
  expect(inputs([]).filter((path) => engine.test(path))).toEqual([])
  expect(inputs(["browser/net/runtime.ts"]).filter((path) => engine.test(path))).toHaveLength(5)
})

for (const entry of [
  "../browser/net/host.ts",
  "./network-browser-worker.ts",
  "../browser/preview1-worker.ts",
]) {
  test(`${entry} excludes the page's network and Wasm inputs from the guest graph`, async () => {
    const result = await Bun.build({
      entrypoints: [fileURLToPath(new URL(entry, import.meta.url))],
      target: "browser",
      metafile: true,
    })
    expect(result.success).toBe(true)
    if (!result.metafile) throw new Error("missing guest graph")
    expect(
      Object.keys(result.metafile.inputs).filter((path) =>
        /browser\/net\/(?:loopback-socket|datagram-port|namespace|runtime|helper|outbound-socket)\.(?:ts|js)$|\.wasm$/.test(
          path,
        ),
      ),
    ).toEqual([])
    expect(result.outputs.some((output) => output.path.endsWith(".wasm"))).toBe(false)
  })
}

for (const entry of ["../index.ts", "../browser/net/helper.ts"]) {
  test(`${entry} never imports relay or carrier implementations`, async () => {
    const result = await Bun.build({
      entrypoints: [fileURLToPath(new URL(entry, import.meta.url))],
      target: "browser",
      metafile: true,
    })
    expect(result.success).toBe(true)
    if (!result.metafile) throw Error("missing no-relay import graph")
    expect(
      Object.keys(result.metafile.inputs).filter((path) =>
        /waffle-relay|(?:^|\/)carriers?\//.test(path),
      ),
    ).toEqual([])
  })
}
