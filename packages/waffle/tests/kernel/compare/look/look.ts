/**
 * What somebody could tell of a system who sees all of it: its files, its processes, what they have open. In words and without the
 * numbers of rows, so that a written answer stays right when the tables get another form.
 */

/** What is said of one thing, by the name of each part. */
export type Said = Readonly<Record<string, string>>
/** Everything that is there, by its name. */
export type Look = ReadonlyMap<string, Said>

const NOTHING = "none"

function describe(said: Said): string {
  const parts = Object.entries(said).map(([part, value]) =>
    value === "" ? part : `${part} ${value}`,
  )
  return parts.join(", ")
}
function changed(before: Said, after: Said): string {
  const parts = new Set(Object.keys(before).concat(Object.keys(after)))
  return Array.from(parts)
    .filter((part) => before[part] !== after[part])
    .map((part) => changedPart(part, before[part], after[part]))
    .join(", ")
}
/** A part without a value is there or not. */
function changedPart(part: string, before: string | undefined, after: string | undefined): string {
  if (after === "") return `now ${part}`
  if (before === "") return after === undefined ? `no longer ${part}` : `now ${part} ${after}`
  return `${part} ${before ?? NOTHING} → ${after ?? NOTHING}`
}
/** A line for each thing that is new, gone or different. */
export function changesOf(before: Look, after: Look): string[] {
  const lines: string[] = []
  for (const [name, said] of before) {
    const now = after.get(name)
    if (!now) lines.push(`${name} is gone`)
    else if (describe(now) !== describe(said)) lines.push(`${name}: ${changed(said, now)}`)
  }
  for (const [name, said] of after)
    if (!before.has(name)) lines.push(`${name} is new: ${describe(said)}`)
  return lines
}
