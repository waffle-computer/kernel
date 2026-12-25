import type { GuestImport } from "../abi/imports.ts"

/**
 * The calls that a program can make, in its own order. The memory that it imports is none of them. Both ends of a lane number the
 * calls by this list.
 */
export const wantedBy = (module: WebAssembly.Module): GuestImport[] =>
  WebAssembly.Module.imports(module)
    .filter(({ kind }) => kind === "function")
    .map(({ module: space, name }) => ({ module: space, name }))
