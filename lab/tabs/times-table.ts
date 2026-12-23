/** Medians of `times.sh`. Usage: bun times-table.ts FILE... */
type Row = Record<string, number | number[] | undefined>
const groups = new Map<string, Row[]>()
for (const path of process.argv.slice(2)) {
  for (const text of (await Bun.file(path).text()).split("\n")) {
    const found = /^(\w+) (lab|main) (\w+) (kept|WRONG) (\{.*\})$/.exec(text)
    if (!found) continue
    const key = `${found[1]} ${found[3]} ${found[2]}`
    groups.set(key, (groups.get(key) ?? []).concat({ ...(JSON.parse(found[5]!) as Row), wrong: found[4] === "WRONG" ? 1 : 0 }))
  }
}
/** A module, so that `await` may stand at the top. */
export {}
const median = (values: number[]): number => values.sort((a, b) => a - b)[values.length >> 1]!
for (const [key, rows] of Array.from(groups).sort(([a], [b]) => a.localeCompare(b))) {
  const of = (name: string): string => {
    const values = rows.flatMap((row) => (typeof row[name] === "number" ? [row[name]] : []))
    return values.length === 0 ? "-" : `${median(values)} (${Math.min(...values)}-${Math.max(...values)})`
  }
  console.log(key, `n=${rows.length}`, ["lock", "open", "mounted", "mountMs", "booted", "works"].map((name) => `${name} ${of(name)}`).join("  "), `wrong ${rows.filter((row) => row.wrong === 1).length}`)
}
