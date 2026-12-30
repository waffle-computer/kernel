// Made by packages/waffle/tooling/kernel-tables.ts. Do not edit.
/** What the core has found to be broken, by the number of `ground::Place`. */
export const BROKEN_PLACES: Readonly<Record<number, string>> = {
  1: "entry without child",
  2: "dirty entry without parent",
  3: "queued row without file",
  4: "dropped row without file",
}
