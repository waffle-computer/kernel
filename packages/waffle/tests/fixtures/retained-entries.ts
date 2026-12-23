/** Bytes and platform objects: no table of the runtime's is inside them. */
function isLeaf(value: object): boolean {
  return (
    ArrayBuffer.isView(value) ||
    value instanceof ArrayBuffer ||
    value instanceof SharedArrayBuffer ||
    value instanceof MessagePort ||
    value instanceof WebAssembly.Module ||
    value instanceof WebAssembly.Memory
  )
}

interface Step {
  readonly path: string
  readonly value: unknown
}

/** The parts of `value`, with every entry of a collection under one path. */
function parts(path: string, value: object): Step[] {
  if (Array.isArray(value) || value instanceof Set)
    return Array.from(value, (part) => ({ path: `${path}[]`, value: part }))
  if (value instanceof Map)
    return Array.from(value).flatMap(([key, part]) => [
      { path: `${path}<key>`, value: key },
      { path: `${path}[]`, value: part },
    ])
  // An accessor may compute or claim something: read stored fields only.
  return Object.entries(Object.getOwnPropertyDescriptors(value)).flatMap(([key, field]) =>
    "value" in field ? [{ path: `${path}.${key}`, value: field.value }] : [],
  )
}

function size(value: object): number | undefined {
  if (value instanceof Map || value instanceof Set) return value.size
  return Array.isArray(value) ? value.length : undefined
}

/**
 * How many entries every map, set and array reachable from `roots` holds, by the path to it.
 * Private `#` fields and closures are out of reach, and so is everything behind `outside`.
 */
export function retainedEntries(
  roots: Readonly<Record<string, object>>,
  outside: readonly object[] = [],
): Record<string, number> {
  const entries: Record<string, number> = {}
  const seen = new Set<object>(outside)
  const queue: Step[] = Object.entries(roots).map(([path, value]) => ({ path, value }))
  for (const { path, value } of queue) {
    if (typeof value !== "object" || value === null || seen.has(value) || isLeaf(value)) continue
    seen.add(value)
    const held = size(value)
    if (held) entries[path] = (entries[path] ?? 0) + held
    queue.push(...parts(path, value))
  }
  return entries
}
