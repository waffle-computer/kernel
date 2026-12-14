// Gzip bytes at the source revision below. The Vite total includes every output,
// even lazy chunks. The other rows are separate builds and overlap.
export const measurement = {
  revision: "1b6e7970dca136f00bb14b9014547d52762d479a",
  date: "2026-12-14",
  bun: "1.4.4",
  vite: "8.3.4",
  filesystemApp: 1416966,
  components: [
    ["WASI core alone", 34511],
    ["VFS guest adapter", 24670],
    ["OPFS I/O worker", 7764],
    ["Filesystem worker", 209465],
    ["Persistent VFS build", 273369],
    ["Process service alone", 157580],
    ["Entry to first spawn", 261948],
    ["Entry to first thread", 266289],
    ["Preview worker", 1541],
    ["Network (translated)", 39314],
    ["Display before replay", 12467],
    ["Display with WebGPU", 50294],
  ],
} as const
