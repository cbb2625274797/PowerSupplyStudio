import { SCOPE_CHANNEL_BY_KEY } from './scopeModel';
import type { ScopeTraceView, TraceFrame, TraceLane } from './scopeTrace';

// WebGL lineWidth is limited to one physical pixel on many Windows drivers.
// Expand each consecutive sample pair to a quad and shade a round-ended line.
const VERTEX = `#version 300 es
layout(location=0) in vec2 corner;
layout(location=1) in vec3 startSample;
layout(location=2) in vec3 endSample;
uniform vec2 screenSize;
uniform vec2 timeRange;
uniform vec2 valueRange;
uniform vec4 lane;
uniform vec3 brush;
out vec2 local;
flat out float segmentLength;

vec2 positionOf(vec2 sampleXY) {
  float x = (sampleXY.x - timeRange.x) * timeRange.y;
  // Clip the projected segment per lane. Clamping samples here would change
  // the slope and draw a false plateau when zooming past the signal.
  float y = (sampleXY.y - valueRange.x) * valueRange.y;
  return lane.xy + lane.zw * vec2(x, 1.0 - y);
}
void main() {
  if (startSample.z == 0.0 && endSample.z == 0.0) {
    gl_Position = vec4(2.0, 2.0, 0.0, 1.0);
    return;
  }
  // At a gap keep the valid endpoint as a dot, never join across missing data.
  vec2 a = positionOf(startSample.z > 0.0 ? startSample.xy : endSample.xy);
  vec2 b = endSample.z > 0.0 ? positionOf(endSample.xy) : a;
  segmentLength = length(b - a);
  vec2 axis = segmentLength > 0.00001 ? (b - a) / segmentLength : vec2(1.0, 0.0);
  float pad = max(brush.x, brush.z) + brush.y;
  local = vec2(mix(-pad, segmentLength + pad, corner.x), pad * corner.y);
  vec2 xy = a + local.x * axis + local.y * vec2(-axis.y, axis.x);
  gl_Position = vec4((xy / screenSize * 2.0 - 1.0) * vec2(1.0, -1.0), 0.0, 1.0);
}`;

const FRAGMENT = `#version 300 es
precision highp float;
in vec2 local;
flat in float segmentLength;
uniform vec3 brush;
uniform vec4 ink;
out vec4 color;
void main() {
  vec2 delta = vec2(local.x - clamp(local.x, 0.0, segmentLength), local.y);
  float d = length(delta);
  float alpha = 1.0 - smoothstep(brush.x - brush.y, brush.x + brush.y, d);
  if (brush.z > 0.0) alpha += (1.0 - alpha) * 0.15 * (1.0 - smoothstep(brush.x, brush.z, d));
  color = vec4(ink.rgb, 1.0) * (alpha * ink.a);
}`;

const FLOATS = 3;
const STRIDE = FLOATS * Float32Array.BYTES_PER_ELEMENT;

interface Stream {
  buffer: WebGLBuffer;
  capacity: number;
  offset: number;
  length: number;
  timeOrigin: number;
  valueOrigin: number;
}

function link(gl: WebGL2RenderingContext): WebGLProgram {
  const program = gl.createProgram();
  if (!program) throw new Error('WebGL program allocation failed');
  try {
    for (const [type, source] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, FRAGMENT]] as const) {
      const shader = gl.createShader(type);
      if (!shader) throw new Error('WebGL shader allocation failed');
      try {
        gl.shaderSource(shader, source);
        gl.compileShader(shader);
        gl.attachShader(program, shader);
      } finally {
        gl.deleteShader(shader);
      }
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new Error(gl.getProgramInfoLog(program) || 'WebGL shader link failed');
    }
    return program;
  } catch (error) {
    gl.deleteProgram(program);
    throw error;
  }
}

function uniforms(gl: WebGL2RenderingContext, program: WebGLProgram) {
  return {
    screen: gl.getUniformLocation(program, 'screenSize'),
    time: gl.getUniformLocation(program, 'timeRange'),
    value: gl.getUniformLocation(program, 'valueRange'),
    lane: gl.getUniformLocation(program, 'lane'),
    brush: gl.getUniformLocation(program, 'brush'),
    ink: gl.getUniformLocation(program, 'ink'),
  };
}

interface Resources {
  gl: WebGL2RenderingContext;
  program: WebGLProgram;
  corners: WebGLBuffer;
  uniforms: ReturnType<typeof uniforms>;
  streams: Stream[];
}

// This layer owns only the traces. The 2D canvas remains independent so that
// switching to the fallback never requires replacing the pointer event target.
export class ScopeWebGL {
  private resources?: Resources;
  private staging = new Float32Array(0);

  constructor(private canvas: HTMLCanvasElement, private redraw: () => void) {
    canvas.addEventListener('webglcontextlost', this.lost);
    canvas.addEventListener('webglcontextrestored', this.restored);
    this.initialize();
  }

  private lost = (event: Event) => {
    event.preventDefault();
    this.resources = undefined;
    this.canvas.style.visibility = 'hidden';
    this.redraw();
  };

  private restored = () => {
    this.initialize();
    this.redraw();
  };

  private initialize(): void {
    this.canvas.style.visibility = 'hidden';
    try {
      const gl = this.canvas.getContext('webgl2', {
        alpha: true, premultipliedAlpha: true, antialias: false, depth: false, stencil: false,
        preserveDrawingBuffer: false, failIfMajorPerformanceCaveat: true,
      });
      if (!gl || gl.isContextLost()) return;
      const program = link(gl);
      const corners = gl.createBuffer();
      if (!corners) {
        gl.deleteProgram(program);
        return;
      }
      this.resources = { gl, program, corners, uniforms: uniforms(gl, program), streams: [] };
      gl.useProgram(program);
      gl.bindBuffer(gl.ARRAY_BUFFER, corners);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, -1, 0, 1, 1, -1, 1, 1]), gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
      for (const index of [1, 2]) {
        gl.enableVertexAttribArray(index);
        gl.vertexAttribDivisor(index, 1);
      }
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.clearColor(0, 0, 0, 0);
      if (gl.getError() !== gl.NO_ERROR) this.release();
    } catch {
      this.release();
    }
  }

  get available(): boolean {
    return !!this.resources && !this.resources.gl.isContextLost();
  }

  private upload(resources: Resources, channel: number, view: ScopeTraceView, lane: TraceLane, retained: number): Stream {
    const { gl, streams } = resources;
    const { samples, first, end, channels } = view;
    const count = end - first;
    let stream = streams[channel];
    if (!stream) {
      const buffer = gl.createBuffer();
      if (!buffer) throw new Error('WebGL trace allocation failed');
      stream = { buffer, capacity: 0, offset: 0, length: 0, timeOrigin: 0, valueOrigin: 0 };
      streams[channel] = stream;
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, stream.buffer);
    // Reserve a contiguous tail so the two instanced attributes always describe
    // adjacent samples, including on the frame that evicts the oldest point.
    const offset = stream.offset + stream.length - retained;
    if (!retained || stream.length < retained || offset + count > stream.capacity
      || Math.abs(view.startMs - stream.timeOrigin) > view.spanMs * 16) {
      retained = 0;
      stream.offset = 0;
      // Subtract origins in double precision before converting to GPU floats.
      stream.timeOrigin = view.startMs;
      stream.valueOrigin = lane.low + (lane.high - lane.low) / 2;
      if (count > stream.capacity || stream.capacity - count < Math.min(count / 4, 1024)) {
        stream.capacity = Math.max(256, count * 2);
        gl.bufferData(gl.ARRAY_BUFFER, stream.capacity * STRIDE, gl.DYNAMIC_DRAW);
        if (gl.getError() !== gl.NO_ERROR) throw new Error('WebGL trace storage unavailable');
      }
    } else {
      stream.offset = offset;
    }
    stream.length = count;
    const size = (count - retained) * FLOATS;
    if (size > 0) {
      if (this.staging.length < size) this.staging = new Float32Array(stream.capacity * FLOATS);
      const { key, selector } = channels[channel];
      // Bulk upload only the newly visible suffix. Built-in channels can read
      // validated f64 slabs directly, with the same f64-origin subtraction as
      // the ordinary path. Custom selectors and tiny appends stay unchanged.
      if (count - retained >= 128 && !Array.isArray(samples) && selector === SCOPE_CHANNEL_BY_KEY[key]?.selector) {
        samples.copyChannelTrace(first + retained, end, key, stream.timeOrigin, stream.valueOrigin, this.staging);
      } else {
        let cursor = 0;
        for (let i = first + retained; i < end; i += 1) {
          const sample = samples.at(i)!;
          const value = selector(sample);
          this.staging[cursor++] = sample.sampledAt! - stream.timeOrigin;
          this.staging[cursor++] = value == null ? 0 : value - stream.valueOrigin;
          this.staging[cursor++] = value == null ? 0 : 1;
        }
      }
      gl.bufferSubData(gl.ARRAY_BUFFER, (stream.offset + retained) * STRIDE, this.staging, 0, size);
    }
    return stream;
  }

  paint(view: ScopeTraceView, frames: TraceFrame[], retained: number, width: number, height: number,
    backingWidth: number, backingHeight: number): boolean {
    const state = this.resources;
    if (!state || state.gl.isContextLost()) return false;
    const { gl, uniforms: u, streams } = state;
    const canvas = this.canvas;
    try {
      if (canvas.width !== backingWidth) canvas.width = backingWidth;
      if (canvas.height !== backingHeight) canvas.height = backingHeight;
      if (gl.drawingBufferWidth !== backingWidth || gl.drawingBufferHeight !== backingHeight) {
        throw new Error('Native WebGL drawing size unavailable');
      }
      gl.viewport(0, 0, backingWidth, backingHeight);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.enable(gl.SCISSOR_TEST);
      const scaleY = backingHeight / height;
      gl.uniform2f(u.screen, width, height);
      const aa = 0.65 * width / backingWidth;
      const segments = view.end - view.first - 1;
      // MAX keeps repeated coverage of a dense trace from defeating the dim
      // effect. Draw the selected trace last, with normal premultiplied alpha.
      for (const dim of [true, false]) {
        gl.blendEquation(dim ? gl.MAX : gl.FUNC_ADD);
        for (let channel = 0; channel < frames.length; channel += 1) {
          const frame = frames[channel];
          if (frame.dim !== dim) continue;
          const lane = frame.lane;
          if (!lane || segments < 1) {
            if (streams[channel]) streams[channel].length = 0;
            continue;
          }
          const stream = this.upload(state, channel, view, lane, retained);
          // Use shared, rounded lane boundaries at fractional DPI. GL's origin
          // is at the bottom left, while the chart is laid out from the top.
          const left = Math.round(lane.left * backingWidth / width);
          const bottom = Math.round(lane.bottom * scaleY);
          gl.scissor(left, backingHeight - bottom, Math.round(lane.right * backingWidth / width) - left,
            bottom - Math.round(lane.top * scaleY));
          gl.vertexAttribPointer(1, 3, gl.FLOAT, false, STRIDE, stream.offset * STRIDE);
          gl.vertexAttribPointer(2, 3, gl.FLOAT, false, STRIDE, (stream.offset + 1) * STRIDE);
          gl.uniform2f(u.time, view.startMs - stream.timeOrigin, 1 / view.spanMs);
          gl.uniform2f(u.value, lane.low - stream.valueOrigin, 1 / Math.max(1e-9, lane.high - lane.low));
          gl.uniform4f(u.lane, lane.left, lane.top, lane.right - lane.left, lane.bottom - lane.top);
          gl.uniform3f(u.brush, frame.lineWidth / 2, aa, frame.glow ? 2.3 : 0);
          const rgb = Number.parseInt(view.channels[channel].color.slice(1), 16);
          gl.uniform4f(u.ink, (rgb >> 16) / 255, ((rgb >> 8) & 255) / 255, (rgb & 255) / 255, dim ? 0.17 : 1);
          gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, segments);
        }
      }
      // The next frame (including an empty view) must clear the entire layer.
      gl.disable(gl.SCISSOR_TEST);
      if (gl.isContextLost()) return false;
      if (canvas.style.visibility !== 'visible') canvas.style.visibility = 'visible';
      return true;
    } catch {
      this.release();
      return false;
    }
  }

  clear(): void {
    if (!this.resources) return;
    const { gl, streams } = this.resources;
    gl.clear(gl.COLOR_BUFFER_BIT);
    for (const stream of streams) if (stream) stream.length = 0;
  }

  private release(): void {
    this.canvas.style.visibility = 'hidden';
    if (!this.resources) return;
    const { gl, program, streams, corners } = this.resources;
    this.resources = undefined;
    if (gl.isContextLost()) return;
    gl.useProgram(null);
    for (const stream of streams) if (stream) gl.deleteBuffer(stream.buffer);
    gl.deleteBuffer(corners);
    gl.deleteProgram(program);
  }

  dispose(): void {
    this.canvas.removeEventListener('webglcontextlost', this.lost);
    this.canvas.removeEventListener('webglcontextrestored', this.restored);
    this.release();
  }
}
