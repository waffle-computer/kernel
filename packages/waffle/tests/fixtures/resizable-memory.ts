export type ConvertibleMemory = WebAssembly.Memory & {
  toResizableBuffer?(): ArrayBuffer | SharedArrayBuffer
}
