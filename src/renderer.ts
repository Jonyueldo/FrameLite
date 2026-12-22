/**
 * Renderer WebGL2 FrameLite — mengolah setiap frame di GPU, tanpa library.
 *
 * Dua tahap (pass) per frame output:
 *  1. UPSCALE + BLEND  : frame sumber diperbesar/diperkecil ke resolusi target dengan
 *                        interpolasi bicubic (Catmull-Rom), lalu dua frame sumber
 *                        (sebelum & sesudah) dicampur sesuai posisi waktunya.
 *                        Campuran inilah yang membuat frame "di antara" untuk FPS Boost.
 *  2. SHARPEN          : penajaman adaptif (unsharp mask yang dibatasi min/max tetangga
 *                        agar tidak muncul halo). Dipakai untuk Resolution Enhancement.
 */

const VERT = `#version 300 es
in vec2 aPos;
void main() { gl_Position = vec4(aPos, 0.0, 1.0); }`;

// Pass 1: letterbox + bicubic Catmull-Rom + blend dua frame.
const FRAG_SCALE = `#version 300 es
precision highp float;
uniform sampler2D uPrev;
uniform sampler2D uNext;
uniform float uMix;        // 0 = frame sebelum, 1 = frame sesudah
uniform vec2 uSrcSize;     // ukuran frame sumber (px)
uniform vec2 uOutSize;     // ukuran output (px)
uniform vec4 uRect;        // area gambar di output: x, y, lebar, tinggi (px, dari kiri-atas)
uniform bool uBicubic;
out vec4 outColor;

// Catmull-Rom 9 sampel memakai filter bilinear hardware (teknik standar).
vec4 bicubic(sampler2D tex, vec2 uv) {
  vec2 p = uv * uSrcSize;
  vec2 c = floor(p - 0.5) + 0.5;
  vec2 f = p - c;
  vec2 w0 = f * (-0.5 + f * (1.0 - 0.5 * f));
  vec2 w1 = 1.0 + f * f * (-2.5 + 1.5 * f);
  vec2 w2 = f * (0.5 + f * (2.0 - 1.5 * f));
  vec2 w3 = f * f * (-0.5 + 0.5 * f);
  vec2 w12 = w1 + w2;
  vec2 t0 = (c - 1.0) / uSrcSize;
  vec2 t3 = (c + 2.0) / uSrcSize;
  vec2 t12 = (c + w2 / w12) / uSrcSize;
  vec4 r = vec4(0.0);
  r += texture(tex, vec2(t0.x, t0.y)) * w0.x * w0.y;
  r += texture(tex, vec2(t12.x, t0.y)) * w12.x * w0.y;
  r += texture(tex, vec2(t3.x, t0.y)) * w3.x * w0.y;
  r += texture(tex, vec2(t0.x, t12.y)) * w0.x * w12.y;
  r += texture(tex, vec2(t12.x, t12.y)) * w12.x * w12.y;
  r += texture(tex, vec2(t3.x, t12.y)) * w3.x * w12.y;
  r += texture(tex, vec2(t0.x, t3.y)) * w0.x * w3.y;
  r += texture(tex, vec2(t12.x, t3.y)) * w12.x * w3.y;
  r += texture(tex, vec2(t3.x, t3.y)) * w3.x * w3.y;
  return clamp(r, 0.0, 1.0);
}

vec4 sampleSrc(sampler2D tex, vec2 uv) {
  return uBicubic ? bicubic(tex, uv) : texture(tex, uv);
}

void main() {
  // gl_FragCoord dihitung dari kiri-bawah; ubah ke kiri-atas.
  vec2 px = vec2(gl_FragCoord.x, uOutSize.y - gl_FragCoord.y);
  vec2 uv = (px - uRect.xy) / uRect.zw;
  if (uv.x < 0.0 || uv.y < 0.0 || uv.x > 1.0 || uv.y > 1.0) {
    outColor = vec4(0.0, 0.0, 0.0, 1.0);   // area letterbox hitam
    return;
  }
  vec4 a = sampleSrc(uPrev, uv);
  vec4 b = sampleSrc(uNext, uv);
  outColor = vec4(mix(a.rgb, b.rgb, uMix), 1.0);
}`;

// Pass 2: penajaman adaptif.
const FRAG_SHARPEN = `#version 300 es
precision highp float;
uniform sampler2D uImg;
uniform vec2 uOutSize;
uniform float uAmount;     // 0 = tanpa penajaman
out vec4 outColor;
void main() {
  vec2 px = 1.0 / uOutSize;
  vec2 uv = gl_FragCoord.xy * px;
  vec3 c = texture(uImg, uv).rgb;
  if (uAmount <= 0.0) { outColor = vec4(c, 1.0); return; }
  vec3 n = texture(uImg, uv + vec2(0.0, px.y)).rgb;
  vec3 s = texture(uImg, uv - vec2(0.0, px.y)).rgb;
  vec3 e = texture(uImg, uv + vec2(px.x, 0.0)).rgb;
  vec3 w = texture(uImg, uv - vec2(px.x, 0.0)).rgb;
  vec3 blur = (n + s + e + w) * 0.25;
  vec3 sharp = c + (c - blur) * uAmount * 2.0;       // unsharp mask
  vec3 lo = min(c, min(min(n, s), min(e, w)));
  vec3 hi = max(c, max(max(n, s), max(e, w)));
  outColor = vec4(clamp(sharp, lo, hi), 1.0);        // batasi agar tidak ada halo
}`;

function compile(gl: WebGL2RenderingContext, type: number, src: string) {
  const s = gl.createShader(type)!;
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error('Shader gagal: ' + gl.getShaderInfoLog(s));
  return s;
}

function program(gl: WebGL2RenderingContext, frag: string) {
  const p = gl.createProgram()!;
  gl.attachShader(p, compile(gl, gl.VERTEX_SHADER, VERT));
  gl.attachShader(p, compile(gl, gl.FRAGMENT_SHADER, frag));
  gl.bindAttribLocation(p, 0, 'aPos');
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error('Program WebGL gagal: ' + gl.getProgramInfoLog(p));
  return p;
}

function makeTexture(gl: WebGL2RenderingContext) {
  const t = gl.createTexture()!;
  gl.bindTexture(gl.TEXTURE_2D, t);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  return t;
}

export class FrameRenderer {
  readonly canvas: OffscreenCanvas;
  private gl: WebGL2RenderingContext;
  private scaleProg: WebGLProgram;
  private sharpProg: WebGLProgram;
  private prevTex: WebGLTexture;
  private nextTex: WebGLTexture;
  private midTex: WebGLTexture;
  private fbo: WebGLFramebuffer;
  private frames = 0;

  constructor(
    private width: number,
    private height: number,
    private srcWidth: number,
    private srcHeight: number,
    private enhance: boolean,
  ) {
    this.canvas = new OffscreenCanvas(width, height);
    const gl = this.canvas.getContext('webgl2', { alpha: false, antialias: false, preserveDrawingBuffer: true });
    if (!gl) throw new Error('WebGL2 tidak tersedia. Aktifkan hardware acceleration di pengaturan browser.');
    this.gl = gl;
    this.scaleProg = program(gl, FRAG_SCALE);
    this.sharpProg = program(gl, FRAG_SHARPEN);

    // Satu segitiga besar yang menutupi seluruh layar.
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    this.prevTex = makeTexture(gl);
    this.nextTex = makeTexture(gl);
    this.midTex = makeTexture(gl);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    this.fbo = gl.createFramebuffer()!;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.midTex, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  /** Masukkan frame sumber baru. Frame lama menjadi "prev", frame baru menjadi "next". */
  pushFrame(source: TexImageSource) {
    const gl = this.gl;
    [this.prevTex, this.nextTex] = [this.nextTex, this.prevTex];
    gl.bindTexture(gl.TEXTURE_2D, this.nextTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
    if (this.frames === 0) {
      // Frame pertama: isi "prev" juga supaya tidak kosong.
      gl.bindTexture(gl.TEXTURE_2D, this.prevTex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
    }
    this.frames++;
  }

  /** Gambar satu frame output. mix = posisi waktu antara frame prev (0) dan next (1). */
  render(mix: number) {
    const gl = this.gl;
    const W = this.width, H = this.height;
    const scale = Math.min(W / this.srcWidth, H / this.srcHeight);
    const dw = Math.round(this.srcWidth * scale);
    const dh = Math.round(this.srcHeight * scale);
    const dx = Math.round((W - dw) / 2);
    const dy = Math.round((H - dh) / 2);

    // Pass 1 → tekstur perantara.
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
    gl.viewport(0, 0, W, H);
    gl.useProgram(this.scaleProg);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this.prevTex);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, this.nextTex);
    const u = (n: string) => gl.getUniformLocation(this.scaleProg, n);
    gl.uniform1i(u('uPrev'), 0);
    gl.uniform1i(u('uNext'), 1);
    gl.uniform1f(u('uMix'), mix);
    gl.uniform2f(u('uSrcSize'), this.srcWidth, this.srcHeight);
    gl.uniform2f(u('uOutSize'), W, H);
    gl.uniform4f(u('uRect'), dx, dy, dw, dh);
    gl.uniform1i(u('uBicubic'), this.enhance ? 1 : 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    // Pass 2 → canvas.
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.useProgram(this.sharpProg);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this.midTex);
    const v = (n: string) => gl.getUniformLocation(this.sharpProg, n);
    gl.uniform1i(v('uImg'), 0);
    gl.uniform2f(v('uOutSize'), W, H);
    // Makin besar pembesaran, makin kuat penajaman (maks 0.6).
    const amount = this.enhance ? Math.min(0.6, 0.25 + 0.15 * Math.max(0, scale - 1)) : 0;
    gl.uniform1f(v('uAmount'), amount);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
}
