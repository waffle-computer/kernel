/** bun calls-table.ts FILE...: the "one call" medians (p95) in microseconds, one column per option. */
type Row = Record<string, { p50: number; p95: number }>
for (const path of Bun.argv.slice(2)) {
  const run = await Bun.file(path).json()
  const options = Object.entries(run.result ?? {}).filter(([, v]) => (v as any)?.["one call (us)"]) as [string, any][]
  const calls = new Set(options.flatMap(([, v]) => Object.keys(v["one call (us)"] as Row)))
  console.log(`\n${path.split("/").at(-1)} ${run.version}, median (p95), µs per call`)
  console.log(`| Call | ${options.map(([name]) => name).join(" | ")} |`)
  console.log(`| --- |${options.map(() => " ---: |").join("")}`)
  for (const call of calls) {
    const cells = options.map(([, v]) => v["one call (us)"][call]).map(c => (c ? `${c.p50} (${c.p95})` : "–"))
    console.log(`| ${call} | ${cells.join(" | ")} |`)
  }
}

export {}
