/** One object with the calls of several groups. A group can have getters, which a spread would read once and for all. */
type Joined<Parts extends readonly object[]> = Parts extends readonly [
  infer First,
  ...infer Rest extends readonly object[],
]
  ? First & Joined<Rest>
  : unknown

export function joined<Parts extends readonly object[]>(...parts: Parts): Joined<Parts> {
  const all = parts.map((part) => Object.getOwnPropertyDescriptors(part))
  return Object.defineProperties({}, Object.assign({}, ...all)) as Joined<Parts>
}
