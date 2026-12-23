/** Usage: bun compare.ts PLAIN.json STORE.json. What fails on the new file store and not on today's driver, with the first line of the reason. */
import type { Case } from "./on-store.ts"
const read = async (path: string): Promise<Map<string, Case>> => new Map(((await Bun.file(path).json()) as Case[]).map((one) => [`${one.file} ${one.name}`, one]))
const [plain, store] = [await read(process.argv[2]!), await read(process.argv[3]!)]
const worse = Array.from(plain).filter(([key, one]) => one.result === "pass" && store.get(key)?.result !== "pass")
const good = Array.from(plain.values()).filter((one) => one.result === "pass").length
const reason = (one: Case | undefined): string => one === undefined ? "did not run" : (/(error: [^\n]*|The new store has no [\w ]+)/.exec(one.why)?.[0] ?? one.why.split("\n").find((line) => line.trim()) ?? one.result).slice(0, 150)
console.log(`${good} pass on today's driver, ${good - worse.length} of them on the new store. ${worse.length} do not:`)
const byFile = Map.groupBy(worse, ([, one]) => one.file)
for (const [file, all] of Array.from(byFile).sort((a, b) => b[1].length - a[1].length)) {
  console.log(`\n${all.length} ${file}`)
  for (const [key, one] of all) console.log(`   ${one.name.slice(0, 130)}\n      ${reason(store.get(key))}`)
}
