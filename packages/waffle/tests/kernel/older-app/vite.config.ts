import { waffle } from "@waffle-os/runtime/vite"
import { defineConfig } from "vite"

export default defineConfig({ plugins: [waffle()], base: "/older/" })
