// Copyright 2026 Frobbly Foundation
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     https://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

const POS_TEX_WIDTH = 256;

const EDGE_VS = `#version 300 es
precision highp float;
layout(location = 0) in float a_nodeIdx;
layout(location = 1) in vec4 a_color;
uniform sampler2D u_posTex;
uniform vec4 u_cam;
uniform vec2 u_res;
uniform float u_edgeAlphaScale;
uniform vec4 u_edgeDimColor;
out vec4 v_color;
void main() {
  int idx = int(a_nodeIdx + 0.5);
  vec2 a_pos = texelFetch(u_posTex, ivec2(idx & 255, idx >> 8), 0).rg;
  vec2 screen = (a_pos + u_cam.xy) * u_cam.z + u_res * 0.5;
  vec2 clip = vec2(
    (screen.x / max(1.0, u_res.x)) * 2.0 - 1.0,
    1.0 - (screen.y / max(1.0, u_res.y)) * 2.0
  );
  gl_Position = vec4(clip, 0.0, 1.0);
  vec4 baseColor = u_edgeDimColor.a >= 0.0 ? u_edgeDimColor : a_color;
  v_color = vec4(baseColor.rgb, clamp(baseColor.a * u_edgeAlphaScale, 0.0, 1.0));
}`;

const EDGE_FS = `#version 300 es
precision mediump float;
in vec4 v_color;
out vec4 outColor;
void main() {
  outColor = vec4(v_color.rgb * v_color.a, v_color.a);
}`;

const CAP_VS = `#version 300 es
void main() {
  vec2 p = vec2(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0);
  gl_Position = vec4(p, 0.0, 1.0);
}`;

const CAP_FS = `#version 300 es
precision mediump float;
out vec4 outColor;
void main() {
  outColor = vec4(0.0);
}`;

const NODE_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec2 a_quad;
layout(location = 1) in float a_nodeIdx;
layout(location = 2) in float a_radius;
layout(location = 3) in vec4 a_color;
uniform sampler2D u_posTex;
uniform vec4 u_cam;
uniform vec2 u_res;
out vec2 v_uv;
out vec4 v_color;
out float v_pxRadius;
void main() {
  int idx = int(a_nodeIdx + 0.5);
  vec2 a_pos = texelFetch(u_posTex, ivec2(idx & 255, idx >> 8), 0).rg;
  float pxRadius = max(0.85, a_radius * u_cam.z);
  vec2 worldCenter = (a_pos + u_cam.xy) * u_cam.z + u_res * 0.5;
  float pad = pxRadius + 1.0;
  vec2 screen = worldCenter + a_quad * pad;
  vec2 clip = vec2(
    (screen.x / max(1.0, u_res.x)) * 2.0 - 1.0,
    1.0 - (screen.y / max(1.0, u_res.y)) * 2.0
  );
  gl_Position = vec4(clip, 0.0, 1.0);
  v_uv = a_quad * (pad / pxRadius);
  v_color = a_color;
  v_pxRadius = pxRadius;
}`;

const NODE_FS = `#version 300 es
precision mediump float;
in vec2 v_uv;
in vec4 v_color;
in float v_pxRadius;
out vec4 outColor;
void main() {
  float d = length(v_uv);
  float feather = clamp(0.85 / max(1.0, v_pxRadius), 0.015, 0.45);
  float cov = 1.0 - smoothstep(1.0 - feather, 1.0 + feather, d);
  if (cov <= 0.001) discard;
  float a = v_color.a * cov;
  outColor = vec4(v_color.rgb * a, a);
}`;

function compileShader(gl, type, source) {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

function linkProgram(gl, vsSrc, fsSrc) {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc);
  if (!vs || !fs) {
    if (vs) gl.deleteShader(vs);
    if (fs) gl.deleteShader(fs);
    return null;
  }
  const prog = gl.createProgram();
  if (!prog) return null;
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    gl.deleteProgram(prog);
    return null;
  }
  return prog;
}

/**
 * Zero-dependency WebGL2 renderer using an RG32F GPU position texture (`texelFetch`)
 * so static edge/node topology stays cached on GPU while position updates stream only 8 bytes/node.
 */
export class GraphWebGLRenderer {
  constructor(canvasEl) {
    this.canvasEl = canvasEl;
    this.gl = null;
    this.supported = false;
    this.edgeCount = 0;
    this.nodeCount = 0;
    this._edgeCapBytes = 0;
    this._nodeCapFloats = 0;
    this._posTexH = 0;
    this._posScratch = new Float32Array(0);

    if (!canvasEl) return;
    const gl = canvasEl.getContext("webgl2", {
      antialias: true,
      alpha: true,
      premultipliedAlpha: true,
      powerPreference: "default",
    });
    if (!gl) return;

    this.edgeProgram = linkProgram(gl, EDGE_VS, EDGE_FS);
    this.nodeProgram = linkProgram(gl, NODE_VS, NODE_FS);
    this.capProgram = linkProgram(gl, CAP_VS, CAP_FS);
    if (!this.edgeProgram || !this.nodeProgram || !this.capProgram) {
      if (this.edgeProgram) gl.deleteProgram(this.edgeProgram);
      if (this.nodeProgram) gl.deleteProgram(this.nodeProgram);
      if (this.capProgram) gl.deleteProgram(this.capProgram);
      this.edgeProgram = null;
      this.nodeProgram = null;
      this.capProgram = null;
      return;
    }

    this.gl = gl;
    this.capVao = gl.createVertexArray();
    this.uEdgeCam = gl.getUniformLocation(this.edgeProgram, "u_cam");
    this.uEdgeRes = gl.getUniformLocation(this.edgeProgram, "u_res");
    this.uEdgePosTex = gl.getUniformLocation(this.edgeProgram, "u_posTex");
    this.uEdgeAlphaScale = gl.getUniformLocation(this.edgeProgram, "u_edgeAlphaScale");
    this.uEdgeDimColor = gl.getUniformLocation(this.edgeProgram, "u_edgeDimColor");

    this.uNodeCam = gl.getUniformLocation(this.nodeProgram, "u_cam");
    this.uNodeRes = gl.getUniformLocation(this.nodeProgram, "u_res");
    this.uNodePosTex = gl.getUniformLocation(this.nodeProgram, "u_posTex");

    // RG32F position texture (256 x ceil(N / 256))
    this.posTex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.posTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RG32F,
      POS_TEX_WIDTH,
      1,
      0,
      gl.RG,
      gl.FLOAT,
      new Float32Array(POS_TEX_WIDTH * 2)
    );
    this._posTexH = 1;

    // Edge VAO + static topology/color buffer (stride 8 bytes: float32 nodeIdx + normalized uint8 rgba)
    this.edgeVao = gl.createVertexArray();
    this.edgeVbo = gl.createBuffer();
    gl.bindVertexArray(this.edgeVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.edgeVbo);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 1, gl.FLOAT, false, 8, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 4, gl.UNSIGNED_BYTE, true, 8, 4);
    gl.bindVertexArray(null);

    // Instanced node VAO: unit quad + per-instance buffer (stride 6 floats / 24 bytes: nodeIdx, rad, r, g, b, a)
    this.nodeVao = gl.createVertexArray();
    this.quadVbo = gl.createBuffer();
    this.nodeVbo = gl.createBuffer();
    gl.bindVertexArray(this.nodeVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quadVbo);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([-1, -1, 1, -1, 1, 1, -1, -1, 1, 1, -1, 1]),
      gl.STATIC_DRAW
    );
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 8, 0);

    gl.bindBuffer(gl.ARRAY_BUFFER, this.nodeVbo);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 1, gl.FLOAT, false, 24, 0);
    gl.vertexAttribDivisor(1, 1);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 1, gl.FLOAT, false, 24, 4);
    gl.vertexAttribDivisor(2, 1);
    gl.enableVertexAttribArray(3);
    gl.vertexAttribPointer(3, 4, gl.FLOAT, false, 24, 8);
    gl.vertexAttribDivisor(3, 1);
    gl.bindVertexArray(null);

    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    this.supported = true;
  }

  resize(width, height, dpr) {
    if (!this.supported || !this.gl) return;
    const w = Math.max(1, Math.round(width * dpr));
    const h = Math.max(1, Math.round(height * dpr));
    if (this.canvasEl.width !== w || this.canvasEl.height !== h) {
      this.canvasEl.width = w;
      this.canvasEl.height = h;
    }
    this.gl.viewport(0, 0, w, h);
  }

  uploadPositions(posFloat32, nodeCount) {
    if (!this.supported || !this.gl || nodeCount <= 0) return;
    const gl = this.gl;
    const texH = Math.max(1, Math.ceil(nodeCount / POS_TEX_WIDTH));
    const needed = POS_TEX_WIDTH * texH * 2;
    if (this._posScratch.length < needed) {
      this._posScratch = new Float32Array(needed);
    }
    const copyLen = Math.min(posFloat32.length, nodeCount * 2);
    this._posScratch.set(posFloat32.subarray(0, copyLen), 0);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.posTex);
    const view = this._posScratch.subarray(0, needed);
    if (texH !== this._posTexH) {
      this._posTexH = texH;
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RG32F, POS_TEX_WIDTH, texH, 0, gl.RG, gl.FLOAT, view);
    } else {
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, POS_TEX_WIDTH, texH, gl.RG, gl.FLOAT, view);
    }
  }

  uploadEdges(uint8Data, byteLen) {
    if (!this.supported || !this.gl) return;
    const gl = this.gl;
    this.edgeCount = Math.floor(byteLen / 8);
    if (this.edgeCount === 0) return;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.edgeVbo);
    const view = uint8Data.subarray(0, byteLen);
    if (byteLen === this._edgeCapBytes) {
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, view);
    } else {
      this._edgeCapBytes = byteLen;
      gl.bufferData(gl.ARRAY_BUFFER, view, gl.STATIC_DRAW);
    }
  }

  uploadNodes(float32Data, floatLen) {
    if (!this.supported || !this.gl) return;
    const gl = this.gl;
    this.nodeCount = Math.floor(floatLen / 6);
    if (this.nodeCount === 0) return;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.nodeVbo);
    const view = float32Data.subarray(0, floatLen);
    if (floatLen > this._nodeCapFloats) {
      this._nodeCapFloats = Math.max(floatLen, Math.ceil(this._nodeCapFloats * 1.5));
      gl.bufferData(gl.ARRAY_BUFFER, this._nodeCapFloats * 4, gl.STATIC_DRAW);
    }
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, view);
  }

  render(
    camX,
    camY,
    zoom,
    width,
    height,
    maxEdgeVerts = this.edgeCount,
    edgeAlphaScale = 1.0,
    edgeDimColor = null,
    lineCap = 1.0,
    bridgeVertStart = 0,
    bridgeCap = 0
  ) {
    if (!this.supported || !this.gl) return;
    const gl = this.gl;
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.posTex);

    const drawVerts = Math.min(this.edgeCount, Math.max(0, maxEdgeVerts | 0));
    if (drawVerts > 0) {
      const cap = lineCap > 0 && lineCap < 1 ? lineCap : 1.0;
      const applyCap = (alpha) => {
        gl.useProgram(this.capProgram);
        gl.bindVertexArray(this.capVao);
        gl.blendColor(0, 0, 0, alpha);
        gl.blendFunc(gl.ZERO, gl.CONSTANT_ALPHA);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      };

      gl.useProgram(this.edgeProgram);
      gl.uniform1i(this.uEdgePosTex, 0);
      gl.uniform4f(this.uEdgeCam, camX, camY, zoom, 0);
      gl.uniform2f(this.uEdgeRes, width, height);
      if (edgeDimColor) {
        gl.uniform4f(
          this.uEdgeDimColor,
          edgeDimColor[0],
          edgeDimColor[1],
          edgeDimColor[2],
          edgeDimColor[3]
        );
      } else {
        gl.uniform4f(this.uEdgeDimColor, 0, 0, 0, -1.0);
      }
      gl.bindVertexArray(this.edgeVao);

      if (
        bridgeVertStart > 0 &&
        bridgeVertStart < drawVerts &&
        bridgeCap > 0 &&
        bridgeCap < cap
      ) {
        const bridgePassAlpha = bridgeCap / cap;
        gl.uniform1f(this.uEdgeAlphaScale, edgeAlphaScale / bridgeCap);
        gl.drawArrays(gl.LINES, bridgeVertStart, drawVerts - bridgeVertStart);
        applyCap(bridgePassAlpha);
        gl.useProgram(this.edgeProgram);
        gl.uniform1f(this.uEdgeAlphaScale, edgeAlphaScale / cap);
        gl.bindVertexArray(this.edgeVao);
        gl.drawArrays(gl.LINES, 0, bridgeVertStart);
        if (cap < 1.0) applyCap(cap);
      } else {
        gl.uniform1f(this.uEdgeAlphaScale, edgeAlphaScale / cap);
        gl.drawArrays(gl.LINES, 0, drawVerts);
        if (cap < 1.0) applyCap(cap);
      }
    }

    if (this.nodeCount > 0) {
      gl.useProgram(this.nodeProgram);
      gl.uniform1i(this.uNodePosTex, 0);
      gl.uniform4f(this.uNodeCam, camX, camY, zoom, 0);
      gl.uniform2f(this.uNodeRes, width, height);
      gl.bindVertexArray(this.nodeVao);
      gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, this.nodeCount);
    }

    gl.bindVertexArray(null);
  }

  clear() {
    if (!this.supported || !this.gl) return;
    this.gl.clearColor(0, 0, 0, 0);
    this.gl.clear(this.gl.COLOR_BUFFER_BIT);
  }

  dispose() {
    const gl = this.gl;
    if (!gl) {
      this.supported = false;
      return;
    }
    if (this.edgeVbo) gl.deleteBuffer(this.edgeVbo);
    if (this.nodeVbo) gl.deleteBuffer(this.nodeVbo);
    if (this.quadVbo) gl.deleteBuffer(this.quadVbo);
    if (this.edgeVao) gl.deleteVertexArray(this.edgeVao);
    if (this.nodeVao) gl.deleteVertexArray(this.nodeVao);
    if (this.capVao) gl.deleteVertexArray(this.capVao);
    if (this.posTex) gl.deleteTexture(this.posTex);
    if (this.edgeProgram) gl.deleteProgram(this.edgeProgram);
    if (this.nodeProgram) gl.deleteProgram(this.nodeProgram);
    if (this.capProgram) gl.deleteProgram(this.capProgram);
    this.capVao = null;
    this.capProgram = null;
    if (this.canvasEl) {
      this.canvasEl.width = 1;
      this.canvasEl.height = 1;
    }
    gl.getExtension("WEBGL_lose_context")?.loseContext();
    this.gl = null;
    this.supported = false;
    this.edgeCount = 0;
    this.nodeCount = 0;
    this._edgeCapBytes = 0;
    this._nodeCapFloats = 0;
    this._posTexH = 0;
    this._posScratch = new Float32Array(0);
  }
}
