/**
 * For measuring only: a change to `ghostty-webgpu` while a page is built. As released, its WebGL drawing asks for the result of
 * each shader right after it was given to the browser, and the page stands still until the browser has compiled it. Changed, all
 * shaders are compiled side by side, and the drawing begins when they are done. The terminal draws with a canvas until then.
 */
const CREATE = "        const context = requireContext(options.canvas, options.presentation);\n        try {\n"
const PROGRAM = "    createProgram(vertexSource, fragmentSource) {\n        const gl = this.context;\n"
const PREPARE = `
const prepared = new WeakMap();
export async function prepareShaders(gl, isBlinking) {
  const compile = (type, source) => {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, isBlinking ? source.replace('const bool ENABLE_TEXT_BLINK = false;', 'const bool ENABLE_TEXT_BLINK = true;') : source);
    gl.compileShader(shader);
    return shader;
  };
  const link = (vertex, fragment) => {
    const program = gl.createProgram();
    gl.attachShader(program, compile(gl.VERTEX_SHADER, vertex));
    gl.attachShader(program, compile(gl.FRAGMENT_SHADER, fragment));
    gl.linkProgram(program);
    return program;
  };
  const extension = gl.getExtension('KHR_parallel_shader_compile');
  if (!extension) return;
  const programs = [link(cellVertexShader, cellFragmentShader), link(glyphVertexShader, glyphFragmentShader)];
  while (!gl.isContextLost() && !programs.every((program) => gl.getProgramParameter(program, extension.COMPLETION_STATUS_KHR))) await new Promise((resolve) => setTimeout(resolve, 4));
  prepared.set(gl, programs);
}
`
export const isGentle = process.env.LAB_SHADERS === "gentle"
export const RENDERER = /ghostty-webgpu\/dist\/render\/webgl\/(?:renderer|text-pass)\.js$/

function exchange(text: string, old: string, now: string): string {
  if (!text.includes(old)) throw new Error(`ghostty-webgpu has changed: ${old}`)
  return text.replace(old, () => now)
}
export function gentle(path: string, text: string): string {
  if (path.endsWith("renderer.js")) {
    const asked = exchange(text, CREATE, `${CREATE}            await prepareShaders(context, options.textBlink ?? false);\n`)
    return exchange(asked, "import { WebGlTextPass }", "import { WebGlTextPass, prepareShaders }")
  }
  const taken = `${PROGRAM}        const ready = prepared.get(gl)?.shift();\n        if (ready && gl.getProgramParameter(ready, gl.LINK_STATUS)) return this.own(ready, (resource) => gl.deleteProgram(resource));\n`
  return exchange(text, PROGRAM, taken) + PREPARE
}
