import type { Area } from './pageTools'

/**
 * 阅读器画质增强：WebGL2 上先用 Lanczos3 缩放到显示像素，再做一遍 CAS 自适应锐化。
 * 算法和锐化强度沿用 Sukimi Desktop 的轻量档（enhance.go），0.40 是对黑白网点实测安全的强度。
 * 结果从共用的 WebGL 画布拷到每页自己的画布上直接显示，不编码成图片：编码一页要上百毫秒，拷贝不到 1 毫秒。
 */
const SHARPNESS = 0.4

const VERT = `#version 300 es
void main() {
  // 一个盖住整个视口的三角形，省掉顶点缓冲
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`

// 输出像素映射回源图坐标，按缩放比加宽核：放大时 6×6 采样，缩小时最多 12×12，避免摩尔纹。
const LANCZOS = `#version 300 es
precision highp float;
uniform sampler2D src;
uniform vec4 rect;
uniform vec2 outSize;
out vec4 color;

float lanczos3(float x) {
  x = abs(x);
  if (x < 1e-5) return 1.0;
  if (x >= 3.0) return 0.0;
  float p = 3.14159265 * x;
  return 3.0 * sin(p) * sin(p / 3.0) / (p * p);
}

void main() {
  // 帧缓冲原点在左下，图片第 0 行在上：输出时翻转纵轴
  vec2 frag = vec2(gl_FragCoord.x, outSize.y - gl_FragCoord.y);
  vec2 c = rect.xy + frag / outSize * rect.zw;
  vec2 s = clamp(outSize / rect.zw, 0.25, 1.0);
  vec2 radius = 3.0 / s;
  ivec2 lo = ivec2(rect.xy);
  ivec2 hi = ivec2(rect.xy + rect.zw) - 1;
  ivec2 first = ivec2(floor(c - radius));
  ivec2 last = ivec2(ceil(c + radius));
  vec4 sum = vec4(0.0);
  float wsum = 0.0;
  for (int y = first.y; y <= last.y; y++) {
    float wy = lanczos3((c.y - (float(y) + 0.5)) * s.y);
    if (wy == 0.0) continue;
    int cy = clamp(y, lo.y, hi.y);
    for (int x = first.x; x <= last.x; x++) {
      float w = lanczos3((c.x - (float(x) + 0.5)) * s.x) * wy;
      sum += texelFetch(src, ivec2(clamp(x, lo.x, hi.x), cy), 0) * w;
      wsum += w;
    }
  }
  // 预乘 alpha：负瓣的振铃不能让颜色超过不透明度
  vec4 p = clamp(sum / max(wsum, 1e-5), 0.0, 1.0);
  color = vec4(min(p.rgb, vec3(p.a)), p.a);
}`

// AMD FidelityFX CAS 的十字 5 点版本：按局部反差决定锐化量，平坦网点区几乎不动。
const CAS = `#version 300 es
precision highp float;
uniform sampler2D src;
uniform float sharpness;
out vec4 color;

vec3 at(ivec2 p, ivec2 hi) { return texelFetch(src, clamp(p, ivec2(0), hi), 0).rgb; }

void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  ivec2 hi = textureSize(src, 0) - 1;
  float a = texelFetch(src, p, 0).a;
  vec3 c = at(p, hi);
  vec3 b = at(p + ivec2(0, 1), hi);
  vec3 h = at(p - ivec2(0, 1), hi);
  vec3 d = at(p - ivec2(1, 0), hi);
  vec3 f = at(p + ivec2(1, 0), hi);
  vec3 mn = min(c, min(min(b, h), min(d, f)));
  vec3 mx = max(c, max(max(b, h), max(d, f)));
  vec3 amp = sqrt(clamp(min(mn, 1.0 - mx) / max(mx, vec3(1e-5)), 0.0, 1.0));
  vec3 w = amp * (-1.0 / (8.0 - 3.0 * clamp(sharpness, 0.0, 1.0)));
  color = vec4(clamp((c + w * (b + d + f + h)) / (1.0 + 4.0 * w), 0.0, a), a);
}`

interface Program {
  prog: WebGLProgram
  uniforms: Record<string, WebGLUniformLocation | null>
}

interface State {
  canvas: HTMLCanvasElement
  gl: WebGL2RenderingContext
  lanczos: Program
  cas: Program
  srcTex: WebGLTexture
  midTex: WebGLTexture
  fbo: WebGLFramebuffer
  maxSize: number
}

let state: State | null = null
/** 建不起 WebGL2 或着色器编译失败：这台设备不再尝试 */
let unsupported = false

function compile(gl: WebGL2RenderingContext, frag: string, names: string[]): Program {
  const prog = gl.createProgram()
  for (const [type, code] of [[gl.VERTEX_SHADER, VERT], [gl.FRAGMENT_SHADER, frag]] as const) {
    const shader = gl.createShader(type)!
    gl.shaderSource(shader, code)
    gl.compileShader(shader)
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader) ?? 'shader')
    gl.attachShader(prog, shader)
  }
  gl.linkProgram(prog)
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog) ?? 'link')
  return { prog, uniforms: Object.fromEntries(names.map((n) => [n, gl.getUniformLocation(prog, n)])) }
}

function texture(gl: WebGL2RenderingContext) {
  const tex = gl.createTexture()
  gl.bindTexture(gl.TEXTURE_2D, tex)
  // 全部用 texelFetch 取整数像素，不经过采样器过滤
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
  return tex
}

/** 上下文丢失后下次调用重建 */
function setup(): State | null {
  if (unsupported) return null
  if (state && !state.gl.isContextLost()) return state
  state = null
  const canvas = document.createElement('canvas')
  // 保留 alpha：透明 PNG 页的透明处要透出阅读器底色，不能变黑
  const gl = canvas.getContext('webgl2', { antialias: false, depth: false, stencil: false, preserveDrawingBuffer: true })
  if (!gl) {
    unsupported = true
    return null
  }
  // 上传时预乘 alpha，与画布的输出格式一致，插值时透明像素的颜色不会渗到边上
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true)
  try {
    state = {
      canvas,
      gl,
      lanczos: compile(gl, LANCZOS, ['src', 'rect', 'outSize']),
      cas: compile(gl, CAS, ['src', 'sharpness']),
      srcTex: texture(gl),
      midTex: texture(gl),
      fbo: gl.createFramebuffer(),
      maxSize: gl.getParameter(gl.MAX_TEXTURE_SIZE) as number,
    }
  } catch {
    if (!gl.isContextLost()) unsupported = true
  }
  return state
}

export const enhanceSupported = () => setup() !== null

/** 显卡纹理边长上限；不支持时为 0 */
export const maxTextureSize = () => setup()?.maxSize ?? 0

/**
 * 把 source 的 area 区域画成 width×height 写进 target（会改 target 的像素尺寸）。
 * source 用 createImageBitmap 解码好的位图；失败时返回 false，target 不动。
 */
export function enhanceInto(target: HTMLCanvasElement, source: ImageBitmap, area: Area, width: number, height: number): boolean {
  const s = setup()
  if (!s) return false
  const { gl, canvas } = s
  try {
    gl.bindTexture(gl.TEXTURE_2D, s.srcTex)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, source)

    canvas.width = width
    canvas.height = height
    gl.viewport(0, 0, width, height)
    gl.bindTexture(gl.TEXTURE_2D, s.midTex)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
    gl.bindFramebuffer(gl.FRAMEBUFFER, s.fbo)
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, s.midTex, 0)
    gl.useProgram(s.lanczos.prog)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, s.srcTex)
    gl.uniform1i(s.lanczos.uniforms.src, 0)
    gl.uniform4f(s.lanczos.uniforms.rect, area.x, area.y, area.width, area.height)
    gl.uniform2f(s.lanczos.uniforms.outSize, width, height)
    gl.drawArrays(gl.TRIANGLES, 0, 3)

    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    gl.useProgram(s.cas.prog)
    gl.bindTexture(gl.TEXTURE_2D, s.midTex)
    gl.uniform1i(s.cas.uniforms.src, 0)
    gl.uniform1f(s.cas.uniforms.sharpness, SHARPNESS)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
    // 画到一半丢了上下文，拷过去的是空白
    if (gl.isContextLost()) return false

    const ctx = target.getContext('2d')
    if (!ctx) return false
    target.width = width
    target.height = height
    ctx.drawImage(canvas, 0, 0)
    return true
  } catch {
    return false
  } finally {
    // 结果已拷进每页自己的画布，共用的纹理和画布缩回 1×1：下一页总会按自己的尺寸重新分配，
    // 不缩回去的话离开阅读器后仍占着一整屏的显存和内存（4K 屏约 70MB）
    if (!gl.isContextLost()) {
      for (const tex of [s.srcTex, s.midTex]) {
        gl.bindTexture(gl.TEXTURE_2D, tex)
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
      }
    }
    canvas.width = 1
    canvas.height = 1
  }
}
