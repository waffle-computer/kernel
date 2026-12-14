import sharp from "sharp"
import { processBoard } from "../scripts/home/iso"

// Rasterize the same projected board as the hero. Only the static PNG ships.
export async function GET(): Promise<Response> {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630">
    <rect width="1200" height="630" fill="#0a0b0f"/>
    <style>
      text{font-family:sans-serif;font-weight:bold;fill:#f2f3f7}
      .st,.glyph{fill:none;stroke:#ced5dc;stroke-width:2}.thin{stroke:#838997}
      .top{fill:#191d26}.side{fill:#11131a}.floor{fill:#07080c}
      .cube,.tag,.pipe,.note{display:none}.on{display:inline}
      .ft,.tag rect{fill:#ffc53d}.fl{fill:#c68612}.fr{fill:#e6a528}
      .shell .ft{fill:#58e0a7}.shell .glyph{stroke:#101215}
      .tag text{font-family:monospace;font-size:12px;fill:#101215}
      .under,.tick{stroke:#ffc53d;stroke-width:4}
    </style>
    <text x="72" y="165" font-size="70" style="fill:#ffc53d">waffle</text>
    <g font-size="61"><text x="72" y="299">A POSIX kernel</text>
    <text x="72" y="375">for WebAssembly</text></g>
    <text x="72" y="505" font-size="24" style="fill:#58e0a7">waffleos.dev</text>
    ${processBoard().replace("<svg ", '<svg x="610" y="72" width="566" height="490" ')}
  </svg>`
  const bytes = await sharp(Buffer.from(svg)).png({ palette: true }).toBuffer()
  return new Response(new Uint8Array(bytes), { headers: { "Content-Type": "image/png" } })
}
