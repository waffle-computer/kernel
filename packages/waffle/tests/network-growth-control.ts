import assert from "node:assert/strict"
import { networkGrowth, traceNetworkGrowth } from "../tooling/network-growth.js"
import { instantiate, type BufferExports } from "../browser/net/network.buffer.js"

/**
 * The translated module grows by copying into a fresh `ArrayBuffer`, so 136 growths leave about
 * 37 GB of dropped buffers for the collector. Bun frees them late enough to peak near 4 GiB, which
 * a memory-capped runner kills. Collecting after each growth bounds the peak without changing the
 * traced allocator or any assertion.
 */
function collectAfterGrowth(exports: BufferExports): Record<string, unknown> {
  let buffer = exports.memory.buffer
  const collecting = (name: "net_write" | "net_udp_send") => {
    const call = exports[name]
    if (typeof call !== "function") throw new Error(`Missing network export ${name}`)
    return (...args: number[]): unknown => {
      const result: unknown = call(...args)
      if (exports.memory.buffer === buffer) return result
      buffer = exports.memory.buffer
      Bun.gc(true)
      return result
    }
  }
  return Object.assign(Object.create(null), exports, {
    net_write: collecting("net_write"),
    net_udp_send: collecting("net_udp_send"),
  })
}

const form = process.argv[2]
const trace =
  form === "wasm"
    ? await networkGrowth(
        new Uint8Array(
          await Bun.file(new URL("../browser/net/network.wasm", import.meta.url)).arrayBuffer(),
        ),
      )
    : (() => {
        const exports = instantiate({ waffle_tcp_host: { io: () => -10 } })
        return traceNetworkGrowth(collectAfterGrowth(exports), exports.memory)
      })()
assert.equal(trace.growthPages.length, 136)
console.log(JSON.stringify({ form, ...trace }))
