/** How the file of a packed program ends. It has no enums, because Node loads it for the build's tools as it is. */
export const PACKED_END = `"waffle":"prepared"}`

/** Anybody can write a file that ends like this. So it says how to read a file, and never that it can be trusted. */
export const isPacked = (source: Uint8Array): boolean =>
  new TextDecoder().decode(source.slice(-PACKED_END.length)) === PACKED_END
