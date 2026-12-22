import { readFileSync } from "node:fs"

// Reaches the host's files, which no simulated program may do.
console.log(readFileSync("anything"))
