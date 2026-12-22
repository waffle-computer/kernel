/** bun show.ts FILE...: one line per result. */
for (const path of Bun.argv.slice(2)) {
  const j = await Bun.file(path).json()
  console.log(`== ${path.split("/").at(-1)} ${j.version ?? ""} ${j.seconds}s load ${JSON.stringify(j.load1)} ${j.failed ?? ""} ${(j.log ?? []).slice(0, 4).join(" | ")}`)
  for (const [k, v] of Object.entries(j.result ?? {}) as [string, any][]) {
    if (v && typeof v === "object" && "ok" in v) { console.log(`  ${v.ok ? "ok  " : "FAIL"} ${k} ${v.ms} ms ${v.error ?? JSON.stringify(v.result).slice(0, 330)}`); continue }
    if (v && typeof v === "object" && "p50" in v) { console.log(`  ${k}: p50 ${v.p50} p95 ${v.p95} min ${v.min} n ${v.n}`); continue }
    if (v && typeof v === "object") { console.log(`  ${k}`); for (const [k2, v2] of Object.entries(v) as [string, any][]) console.log(`    ${k2}: ${v2 && typeof v2 === "object" && "p50" in v2 ? `p50 ${v2.p50} p95 ${v2.p95} min ${v2.min} n ${v2.n}` : JSON.stringify(v2).slice(0, 900)}`); continue }
    console.log(`  ${k}: ${JSON.stringify(v)}`)
  }
}

export {}
