/** Writes a text into the memory of a program, and answers how many bytes it has. `encodeInto` can't: browsers refuse shared memory there. */
export function putText(memory: Uint8Array, at: number, text: string): number {
  const bytes = new TextEncoder().encode(text)
  memory.set(bytes, at)
  return bytes.length
}
