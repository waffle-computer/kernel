/** Preloaded into every Bun process of `report:unused:production`. Knip itself then stays until a signal ends it. */
const HELD_CONFIG = "knip.production.json"
const HOUR_MS = 3_600_000

if (process.argv.some((arg) => arg.endsWith(HELD_CONFIG)))
  await new Promise(() => setInterval(() => {}, HOUR_MS))

export {}
