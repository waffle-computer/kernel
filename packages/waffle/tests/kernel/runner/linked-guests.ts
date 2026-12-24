/** C programs whose libraries are joined to them, as `ld.so` does it on Linux. */
import { basename, join } from "node:path"
import { mergeLinked } from "../../../kernel/linking/merge.ts"
import { CONSTRUCTORS, describeProgram, RESERVE } from "./linked-members.ts"

export interface Library {
  readonly id: string
  readonly bytes: Uint8Array<ArrayBuffer>
}
export type Run = (command: readonly string[]) => Promise<void>

/** The linker gives every library these itself. */
const OF_LINKER = new Set(["memory", "__indirect_function_table", "__memory_base", "__table_base"])

export const libraryName = (source: string): string => basename(source, ".library.c")

/** Compiles one. `clang` is the compiler with its target and its C library. */
export async function buildLibrary(
  source: string,
  clang: readonly string[],
  out: string,
  run: Run,
): Promise<Library> {
  const id = libraryName(source)
  const [object, file] = [join(out, `${id}.o`), join(out, `${id}.side`)]
  await run(clang.concat("-O2", "-fPIC", "-c", source, "-o", object))
  const linker = join(clang[0]!, "../wasm-ld")
  await run(
    [linker, "--shared", "--experimental-pic", "--no-entry", "--allow-undefined"].concat(
      ["--import-memory=env,memory", "--import-table", `--export=${CONSTRUCTORS}`],
      [object, "-o", file],
    ),
  )
  return { id, bytes: new Uint8Array(await Bun.file(file).arrayBuffer()) }
}
/** What the program has to have for its libraries, as options for the linker. */
export function wantedBy(libraries: readonly Library[]): string[] {
  const wanted = new Set([RESERVE])
  for (const { bytes } of libraries) {
    const module = new WebAssembly.Module(bytes)
    const own = new Set(WebAssembly.Module.exports(module).map(({ name }) => name))
    for (const { module: space, name } of WebAssembly.Module.imports(module)) {
      const isOfCore = space === "env" || space.startsWith("GOT.")
      if (isOfCore && !own.has(name) && !OF_LINKER.has(name)) wanted.add(name)
    }
  }
  return Array.from(wanted, (name) => `-Wl,--export=${name}`).concat("-Wl,--export-table")
}
/** One program of a core and its libraries. It is prepared like any other afterwards, so the libraries' loops are checked too. */
export const linked = (core: Uint8Array, libraries: readonly Library[]): Uint8Array<ArrayBuffer> =>
  mergeLinked(
    describeProgram(
      core,
      libraries.map(({ id, bytes }) => ({ id, source: bytes })),
    ),
  )
