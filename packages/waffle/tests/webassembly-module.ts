/**
 * What the libraries leave out. For them a compiled module has no members, so the bytes of a file could stand in its place. This is in
 * every engine, and the bytes have another text there. Only types: nothing of it runs, and an app that uses the package doesn't get it.
 */
declare global {
  namespace WebAssembly {
    interface Module {
      readonly [Symbol.toStringTag]: "WebAssembly.Module"
    }
  }
}
export {}
