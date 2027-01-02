/** The calls on files for the programs of a Worker, which find the bytes that somebody has mapped where those are. */
import type { RustCore } from "./core.ts"
import { FileImports } from "./shared-memory/files/imports.ts"
import { publishFor } from "./shared-memory/files/publish.ts"
import { workerFiles } from "./shared-memory/files/worker.ts"

export const mappedFiles = (core: RustCore): FileImports =>
  new FileImports(workerFiles(core, publishFor(core)))
