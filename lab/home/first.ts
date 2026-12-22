/** The command timings under the name that an early queued job uses. Usage: bun first.ts ENGINE OUT.json */
process.argv.splice(3, 0, "commands")
await import("./measure.ts")
export {}
