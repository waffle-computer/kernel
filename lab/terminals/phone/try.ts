/** Runs what `build.ts` made in WebKit on this machine, before a phone gets it. Usage: try.ts BUILD */
import { ENGINES, PLAYWRIGHT, settingsOf } from "../../home/browsers.ts"

const [build] = process.argv.slice(2) as [string]
const PORT = "18471"
const server = Bun.spawn(["bun", `${build}/serve.js`, PORT, `${build}/try.jsonl`, "150"], { stdout: "inherit", stderr: "inherit" })
const { webkit } = await import(PLAYWRIGHT)
const browser = await webkit.launch({ headless: true, executablePath: ENGINES.webkit, ...settingsOf("webkit") })
const page = await browser.newPage()
page.on("console", (message: { text(): string }) => console.log("console", message.text()))
page.on("pageerror", (error: Error) => console.log("page error", error.message))
await Bun.sleep(500)
await page.goto(`http://127.0.0.1:${PORT}/`)
const code = await server.exited
await Promise.race([browser.close(), Bun.sleep(5000)])
process.exit(code)
