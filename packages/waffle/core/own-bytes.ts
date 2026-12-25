/**
 * A copy of bytes that somebody else may change later, in a buffer of just their size that is not shared. `slice()` can't be
 * used for this: that of a `Buffer`, which Node, Bun and many pages have, answers with the same memory.
 */
export const ownBytes = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => new Uint8Array(bytes)
