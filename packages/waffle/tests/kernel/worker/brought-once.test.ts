/** The page brings a program's bytes for the copies of its functions once, however often those are made. */
import { expect, spyOn } from "bun:test"
import { EIO } from "../../../kernel/abi/wire.ts"
import { companion } from "../../../kernel/worker/companion.ts"
import {
  type ForkFileAnswer,
  type ForkFileRequest,
  takeForkFile,
} from "../../../kernel/worker/fork-files.ts"
import type { Forking } from "../../../kernel/worker/options.ts"
import { RELEASE, WAFFLIFY } from "../places.ts"
import { testReleased } from "../program-tests.ts"
import { NO_MEMORY } from "./made-copies.ts"

testReleased("copies that are made again for lack of memory need no bytes again", async () => {
  // Its copies are in files of their own, and this page can't get them.
  const bytes = await Bun.file(`${RELEASE}/bash.wasm`).bytes()
  const program: Forking = {
    id: 7,
    module: await WebAssembly.compile(bytes),
    bytes: () => undefined,
  }
  const url = Bun.pathToFileURL(WAFFLIFY)
  const tool = { module: await WebAssembly.compile(await Bun.file(url).bytes()), url: url.href }
  const programs: number[] = []
  const answerTo = ({ copies, bytesOf }: ForkFileRequest): ForkFileAnswer => {
    if (copies) return { errno: EIO }
    if (bytesOf === undefined) return tool
    programs.push(bytesOf)
    return { bytes }
  }
  const page = spyOn(globalThis, "postMessage").mockImplementation((request: ForkFileRequest) =>
    queueMicrotask(() => takeForkFile({ forkFile: request.forkFile, answer: answerTo(request) })),
  )
  const compile = spyOn(WebAssembly, "compile").mockRejectedValueOnce(NO_MEMORY)
  try {
    const { signal } = new AbortController()
    await expect(companion(program, 0, signal)).rejects.toBe(NO_MEMORY)
    expect(await companion(program, 0, signal)).toMatchObject({ hasAll: true })
    expect(programs).toEqual([program.id])
  } finally {
    compile.mockRestore()
    page.mockRestore()
  }
})
