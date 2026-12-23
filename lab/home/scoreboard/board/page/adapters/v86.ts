import { CaseId } from "../../lib/cases.ts"
import { type GuestAdapter, runOne } from "../suite.ts"

interface Emulator {
  add_listener(event: string, fn: (byte: number) => void): void
  serial0_send(text: string): void
}

const DIR = "/tmp/wb"
const PROMPT = "~%"

export function createAdapter(): GuestAdapter {
  const meta: Record<string, unknown> = { cpus: 1, storage: "guest RAM", guestMemoryMiB: 256, shell: "BusyBox ash (Buildroot)" }
  let emulator: Emulator
  let output = ""
  let listener: ((text: string) => void) | undefined
  const waitFor = (marker: string, timeoutMs: number): Promise<void> =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`v86: no ${marker} in ${timeoutMs} ms: ${output.slice(-400)}`)), timeoutMs)
      const check = (text: string): void => {
        if (!text.includes(marker)) return
        clearTimeout(timer)
        listener = undefined
        resolve()
      }
      listener = check
      check(output)
    })
  const type = async (line: string): Promise<void> => {
    output = ""
    emulator.serial0_send(`${line}\n`)
  }
  const putText = async (rel: string): Promise<void> => {
    const text = await (await fetch(`/inputs/${rel}`)).text()
    await type(`stty -echo; cat >${DIR}/${rel} <<'SB_EOF'`)
    for (const line of text.trimEnd().split("\n")) {
      emulator.serial0_send(`${line}\n`)
      await new Promise((r) => setTimeout(r, 2))
    }
    output = ""
    emulator.serial0_send(`SB_EOF\necho PUT_''OK; stty echo\n`)
    await waitFor("PUT_OK\r\n", 60_000)
  }
  const guest: GuestAdapter = {
    meta,
    async boot() {
      const url = new URL("/v86/libv86.mjs", location.href).href
      const mod = (await import(url)) as { V86: new (config: Record<string, unknown>) => Emulator }
      emulator = new mod.V86({
        wasm_path: "/v86/v86.wasm",
        memory_size: 256 * 1024 * 1024,
        vga_memory_size: 2 * 1024 * 1024,
        bios: { url: "/v86/seabios.bin" },
        vga_bios: { url: "/v86/vgabios.bin" },
        bzimage: { url: "/v86/buildroot.bin" },
        cmdline: "tsc=reliable mitigations=off random.trust_cpu=on console=ttyS0",
        autostart: true,
        disable_keyboard: true,
        disable_mouse: true,
        disable_speaker: true,
      })
      emulator.add_listener("serial0-output-byte", (byte) => {
        output += String.fromCharCode(byte)
        if (byte === 10 || output.endsWith(PROMPT)) listener?.(output)
      })
      await waitFor(PROMPT, 120_000)
      meta.promptMs = performance.now()
      await type("echo V86_''READY")
      await waitFor("V86_READY\r\n", 30_000)
    },
    async prepare() {
      await type(`mkdir -p ${DIR}; echo DIR_''OK`)
      await waitFor("DIR_OK\r\n", 30_000)
      for (const rel of ["b.sh", "gen.awk", "bench.py"]) await putText(rel)
      await runOne(guest, CaseId.GEN)
      meta.check = (await runOne(guest, CaseId.CHECK)).result
      meta.env = (await runOne(guest, CaseId.ENV)).result
    },
    async start(caseId, id, onText) {
      await type(`sh ${DIR}/b.sh ${caseId} ${id}`)
      listener = onText
    },
  }
  return guest
}
