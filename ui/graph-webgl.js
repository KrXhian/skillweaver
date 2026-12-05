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

const EDGE_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec2 a_pos;
layout(location = 1) in vec4 a_color;
uniform vec4 u_cam;
uniform vec2 u_res;
out vec4 v_color;
void main() {
  vec2 screen = (a_pos + u_cam.xy) * u_cam.z + u_res * 0.5;
  vec2 clip = vec2(
    (screen.x / max(1.0, u_res.x)) * 2.0 - 1.0,
    1.0 - (screen.y / max(1.0, u_res.y)) * 2.0
  );
  gl_Position = vec4(clip, 0.0, 1.0);
  v_color = a_color;
}`;

const EDGE_FS = `#version 300 es
precision mediump float;
in vec4 v_color;
out vec4 outColor;
void main() {
  outColor = vec4(v_color.rgb * v_color.a, v_color.a);
}`;

const NODE_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec2 a_quad;
layout(location = 1) in vec2 a_pos;
layout(location = 2) in float a_radius;
layout(location = 3) in vec4 a_color;
uniform vec4 u_cam;
uniform vec2 u_res;
out vec2 v_uv;
out vec4 v_color;
out float v_pxRadius;
void main() {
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
  float feather = 1.25 / max(1.0, v_pxRadius);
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
 * Zero-dependency WebGL2 renderer for thousands of edges and instanced SDF circles.
 * Camera pan and zoom only update GPU uniforms without re-uploading geometry buffers.
 */
export class GraphWebGLRenderer {
  constructor(canvasEl) {
    this.canvasEl = canvasEl;
    this.gl = null;
    this.supported = false;
    this.edgeCount = 0;
    this.nodeCount = 0;
    this._edgeCapFloats = 0;
    this._nodeCapFloats = 0;

    if (!canvasEl) return;
    const gl = canvasEl.getContext("webgl2", {
      antialias: false,
      alpha: true,
      premultipliedAlpha: true,
      powerPreference: "default",
    });
    if (!gl) return;

    this.edgeProgram = linkProgram(gl, EDGE_VS, EDGE_FS);
    this.nodeProgram = linkProgram(gl, NODE_VS, NODE_FS);
    if (!this.edgeProgram || !this.nodeProgram) return;

    this.gl = gl;
    this.uEdgeCam = gl.getUniformLocation(this.edgeProgram, "u_cam");
    this.uEdgeRes = gl.getUniformLocation(this.edgeProgram, "u_res");
    this.uNodeCam = gl.getUniformLocation(this.nodeProgram, "u_cam");
    this.uNodeRes = gl.getUniformLocation(this.nodeProgram, "u_res");

    // Edge VAO + dynamic vertex buffer (stride 6 floats: x, y, r, g, b, a)
    this.edgeVao = gl.createVertexArray();
    this.edgeVbo = gl.createBuffer();
    gl.bindVertexArray(this.edgeVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.edgeVbo);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 24, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 24, 8);
    gl.bindVertexArray(null);

    // Instanced node VAO: static unit quad + per-instance buffer (stride 7 floats: x, y, rad, r, g, b, a)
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
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 28, 0);
    gl.vertexAttribDivisor(1, 1);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 1, gl.FLOAT, false, 28, 8);
    gl.vertexAttribDivisor(2, 1);
    gl.enableVertexAttribArray(3);
    gl.vertexAttribPointer(3, 4, gl.FLOAT, false, 28, 12);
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

  uploadEdges(float32Data, floatLen) {
    if (!this.supported || !this.gl) return;
    const gl = this.gl;
    this.edgeCount = Math.floor(floatLen / 6);
    if (this.edgeCount === 0) return;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.edgeVbo);
    const view = float32Data.subarray(0, floatLen);
    if (floatLen > this._edgeCapFloats) {
      this._edgeCapFloats = Math.max(floatLen, Math.ceil(this._edgeCapFloats * 1.5));
      gl.bufferData(gl.ARRAY_BUFFER, this._edgeCapFloats * 4, gl.DYNAMIC_DRAW);
    }
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, view);
  }

  uploadNodes(float32Data, floatLen) {
    if (!this.supported || !this.gl) return;
    const gl = this.gl;
    this.nodeCount = Math.floor(floatLen / 7);
    if (this.nodeCount === 0) return;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.nodeVbo);
    const view = float32Data.subarray(0, floatLen);
    if (floatLen > this._nodeCapFloats) {
      this._nodeCapFloats = Math.max(floatLen, Math.ceil(this._nodeCapFloats * 1.5));
      gl.bufferData(gl.ARRAY_BUFFER, this._nodeCapFloats * 4, gl.DYNAMIC_DRAW);
    }
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, view);
  }

  render(camX, camY, zoom, width, height) {
    if (!this.supported || !this.gl) return;
    const gl = this.gl;
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);

    if (this.edgeCount > 0) {
      gl.useProgram(this.edgeProgram);
      gl.uniform4f(this.uEdgeCam, camX, camY, zoom, 0);
      gl.uniform2f(this.uEdgeRes, width, height);
      gl.bindVertexArray(this.edgeVao);
      gl.drawArrays(gl.LINES, 0, this.edgeCount);
    }

    if (this.nodeCount > 0) {
      gl.useProgram(this.nodeProgram);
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
    if (this.edgeProgram) gl.deleteProgram(this.edgeProgram);
    if (this.nodeProgram) gl.deleteProgram(this.nodeProgram);
    gl.getExtension("WEBGL_lose_context")?.loseContext();
    this.gl = null;
    this.supported = false;
    this.edgeCount = 0;
    this.nodeCount = 0;
    this._edgeCapFloats = 0;
    this._nodeCapFloats = 0;
  }
}
