/// <reference lib="webworker" />
/** The steps before a program that forks can start for the first time, each timed alone and once, in a Worker that has done nothing before. */
import { loadWafflifyCompanion } from "../../packages/waffle/interrupt/wafflify.ts"
import { extractRewindMap, lazyOrdinalsOf } from "../../packages/waffle/interrupt/rewind-map.ts"
import { prepare, prepareCompanion } from "../combined/prepare.ts"

const ms: Record<string, number> = {}
let from = 0
const begin = (): void => void (from = performance.now())
const end = (step: string): void => void (ms[step] = performance.now() - from)

onmessage = async ({ data: source }: MessageEvent<Uint8Array<ArrayBuffer>>) => {
  begin()
  const { bytes } = prepare(source)
  end("rewrite")
  begin()
  const module = await WebAssembly.compile(bytes)
  end("compile")
  if (!WebAssembly.Module.imports(module).some(({ name }) => name === "fork_reserve")) return postMessage(ms)
  begin()
  const synthesize = await loadWafflifyCompanion(new URL("/wafflify.wasm", location.origin))
  end("load the fork tool")
  begin()
  lazyOrdinalsOf(extractRewindMap(source))
  end("map")
  begin()
  const companion = synthesize(source).bytes
  end("make the fork module")
  begin()
  const prepared = prepareCompanion(companion)
  end("rewrite it")
  begin()
  await WebAssembly.compile(prepared)
  end("compile it")
  postMessage(ms)
}
