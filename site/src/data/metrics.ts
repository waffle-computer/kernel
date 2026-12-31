// Historical build of the previous kernel. Gzip response bodies for the Vite filesystem app. Bun's separate component
// builds overlap each other and use a different bundler.
const core = 34511
export const measurement = {
  revision: "7f02ca0198bd6dc68ea3ab624a4de8b82f6f121f",
  date: "2026-12-14",
  bun: "1.4.4",
  vite: "8.3.4",
  initial: 313137,
  wafflify: 428312,
  components: [
    ["WASI core", core],
    ["Filesystem worker", 209465],
    ["Entry to first spawn", 261879],
    ["Loopback network", 51731],
    ["Display owner", 9086],
    ["Display service before replay", 12467],
    ["Preview service worker", 1541],
    ["OPFS I/O worker", 7764],
    ["VFS guest adapter", 24670],
    ["Persistent VFS build", 273369],
    ["Process service alone", 157580],
    ["Entry to first thread", 266220],
    ["Display with WebGPU", 50294],
  ],
} as const

export function kilobytes(bytes: number): string {
  return `${Number((bytes / 1000).toFixed(bytes < 100000 ? 1 : 0))} KB`
}
