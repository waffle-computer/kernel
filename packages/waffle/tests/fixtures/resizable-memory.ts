export type ConvertibleMemory = WebAssembly.Memory & {
  toResizableBuffer?(): ArrayBuffer | SharedArrayBuffer
  toFixedLengthBuffer?(): ArrayBuffer | SharedArrayBuffer
}

/** Does what only an embedder may do: makes `memory.buffer` one buffer that grows in place. */
export function makeResizable(memory: ConvertibleMemory): ArrayBuffer | SharedArrayBuffer {
  if (!memory.toResizableBuffer) throw new Error("required positive guard: conversion must arm")
  return memory.toResizableBuffer()
}
