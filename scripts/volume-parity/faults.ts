// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * The deliberate faults the volume checks must catch: substitutions in
 * the march's GLSL (`index.ts`) and in the atlas's source
 * (`assembly.ts`) and the pass's (`pass.ts`). Each `find` must occur exactly once in its target,
 * and `faults.test.ts` holds that in the unit suite, so a fault whose
 * text moved fails in CI rather than only when someone runs a browser
 * job that takes minutes.
 */

export interface GlslFault {
  name: string
  /** Text the substitution replaces in `VOLUME_MARCH_GLSL`, which must occur exactly once. */
  find?: string
  replace?: string
  /** Sample the volume with REPEAT, as a host that forgot the clamp would. */
  wrapRepeat?: boolean
}

export const GLSL_FAULTS: GlslFault[] = [
  {
    name: 'level order swapped',
    find: 'return vec2(c0 * (1.0 - wl) + c1 * wl, 1.0);',
    replace: 'return vec2(c1 * (1.0 - wl) + c0 * wl, 1.0);',
  },
  { name: 'tile UV unclamped (REPEAT)', wrapRepeat: true },
  {
    name: 'tile UV unclamped (eight-tap)',
    find: 'float x = clamp(uv.x * float(size.x) - 0.5, 0.0, float(size.x - 1));',
    replace: 'float x = uv.x * float(size.x) - 0.5;',
  },
  {
    name: 'missing / e',
    find: 'dt * VOLUME_EARTH_RADIUS_M / (1000.0 * e)',
    replace: 'dt * VOLUME_EARTH_RADIUS_M / 1000.0',
  },
  {
    name: 'extinction flag read backwards',
    find: 'if (!uVolumeOpacityFromValue) return alpha * s.y;',
    replace: 'if (uVolumeOpacityFromValue) return alpha * s.y;',
  },
  {
    name: 'opacity from the value with no gate',
    find: 'float amount = alpha > 0.0 ? clamp(',
    replace: 'float amount = true ? clamp(',
  },
  {
    name: 'V flipped',
    find: 'uv = vec2(du / width, (n - lat) / (n - s));',
    replace: 'uv = vec2(du / width, (lat - s) / (n - s));',
  },
  {
    name: "the spike's longitude frame",
    find: 'degrees(atan(n.z, n.x))',
    replace: 'degrees(atan(n.x, n.z))',
  },
  { name: 'ground ignored', find: 'if (dot(o, d) < 0.0) t1 = ', replace: 'if (false) t1 = ' },
  { name: 'no-data blended', find: 'if (c >= lo) {', replace: 'if (true) {' },
  {
    name: 'a value volume taken off the two-read path',
    find: 'if (lo == 0.0 || uVolumeOpacityFromValue) {',
    replace: 'if (lo == 0.0) {',
  },
  {
    name: 'north bound dropped',
    find: 'if (uVolumeClip.y != 0) n = ',
    replace: 'if (false) n = ',
  },
  {
    name: 'wide wedge intersected',
    find: 'return VolumeBound(eastOfW, westOfE, uVolumeClip.w != 0, true);',
    replace: 'return VolumeBound(eastOfW, westOfE, false, true);',
  },
  {
    name: 'levels linear in height',
    find: 'level = a * (1.0 - f) + b * f;',
    replace: 'level = (heightM - bottom) / (top - bottom) * float(textureSize(uVolume, 0).z - 1);',
  },
  {
    name: 'an unused bound taken as a bound',
    find: 'VolumeBound volumeOff() { return VolumeBound(volumeNone(), volumeNone(), false, false); }',
    replace: 'VolumeBound volumeOff() { return VolumeBound(volumeNone(), volumeNone(), false, true); }',
  },
  { name: 'inside the Earth not seen out of', find: 't0 = max(t0, ground.y);', replace: '' },
  {
    name: 'the floor not lifted',
    find: 'lift = max(0.0, uVolumeFloor.x + uVolumeFloor.y * volumeGround(uv));',
    replace: 'lift = 0.0;',
  },
  {
    name: 'the floor not clamped at sea level',
    find: 'lift = max(0.0, uVolumeFloor.x + uVolumeFloor.y * volumeGround(uv));',
    replace: 'lift = uVolumeFloor.x + uVolumeFloor.y * volumeGround(uv);',
  },
  { name: 'the ground seen through', find: 'if (lift > 0.0) break;', replace: 'if (lift > 0.0) continue;' },
  { name: 'a ray ended under unlifted ground', find: 'if (lift > 0.0) break;', replace: 'break;' },
  {
    name: 'the ground read from the top level',
    find: 'ivec3(col, row, uVolumeLevels), 0)',
    replace: 'ivec3(col, row, uVolumeLevels - 1), 0)',
  },
  {
    name: 'the floor sampled half a texel off',
    find: 'float gx = clamp(uv.x * float(size.x) - 0.5,',
    replace: 'float gx = clamp(uv.x * float(size.x),',
  },
  { name: 'the shell top not raised by the floor', find: ' / VOLUME_EARTH_RADIUS_M + uVolumeFloor.z;', replace: ' / VOLUME_EARTH_RADIUS_M;' },
  {
    name: 'ray-sphere by cancellation',
    find: 'vec3 f = o - b * d;\n  float h = r * r - dot(f, f);',
    replace: 'float h = b * b - (dot(o, o) - r * r);',
  },
]

export interface AtlasFault {
  name: string
  /** Text the substitution replaces in `volumeAtlas.ts`, which must occur exactly once. */
  find: string
  replace: string
}

export const ATLAS_FAULTS: AtlasFault[] = [
  {
    name: 'gutter not skipped',
    find: 'return { layer, x: r.x, y: r.y,',
    replace: 'return { layer, x: r.x - layout.tile.gutter, y: r.y - layout.tile.gutter,',
  },
  {
    name: 'slot used as the layer',
    find: 'levelsInFrame(layout, frame).map(level => copy(level, layout.levels[level].at))',
    replace: 'levelsInFrame(layout, frame).map(level => copy(layout.levels[level].at.slot, layout.levels[level].at))',
  },
  {
    name: 'the surface tile not copied',
    find: 'copies.push(copy(surface, tile.at))',
    replace: 'void copy',
  },
  {
    name: 'the surface tile copied over the top level',
    find: 'copies.push(copy(surface, tile.at))',
    replace: 'copies.push(copy(surface - 1, tile.at))',
  },
  {
    name: 'no layer for the surface tile',
    find: 'layout.tile.height, volumeLayerCount(layout))',
    replace: 'layout.tile.height, layout.levels.length)',
  },
  { name: 'transposed tile copied as stored', find: 'if (!c.transposed) {', replace: 'if (true) {' },
  { name: 'transposed axes not swapped', find: 'uOrigin + p.yx', replace: 'uOrigin + p.xy' },
  {
    name: 'frame flipped on upload',
    find: 'luma code.\n    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false)',
    replace: 'luma code.\n    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true)',
  },
  {
    name: 'header read bottom-up',
    find: 'gl.readPixels(header.x, header.y, w, h,',
    replace: 'gl.readPixels(header.x, this.layout.frame.height - header.y - h, w, h,',
  },
  {
    name: 'state left as the atlas set it',
    find: '      return decision\n    } finally {\n      restore()\n    }',
    replace: '      return decision\n    } finally {\n    }',
  },
  {
    name: 'the filling array shown',
    find: 'this.arrays[1 - this.filling] : null',
    replace: 'this.arrays[this.filling] : null',
  },
  {
    name: 'a plane\'s stride ignored on upload',
    find: 'this.unpackDefaults(source.stride === width ? 0 : source.stride)',
    replace: 'this.unpackDefaults(0)',
  },
  {
    name: 'a plane\'s header read at its width',
    find: 'readVolumeHeaderBits(plane.data, plane.stride, header)',
    replace: 'readVolumeHeaderBits(plane.data, plane.width, header)',
  },
  {
    name: 'a picture\'s size not checked',
    find: 'if (size.width !== width || size.height !== height) {',
    replace: 'if (false) {',
  },
  {
    name: 'a short plane not checked',
    find: 'if (plane.data.length < stride * (height - 1) + width)',
    replace: 'if (false)',
  },
  {
    name: 'a VideoFrame measured by its width',
    find: 'if (typeof VideoFrame !== \'undefined\' && source instanceof VideoFrame) {',
    replace: 'if (false) {',
  },
  {
    name: 'a lost context assembled',
    find: "if (gl.isContextLost()) return { kind: 'skip', reason: 'context-lost' }",
    replace: '',
  },
  {
    name: 'the draw framebuffer put back as the read one',
    find: 'gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, drawFb)',
    replace: 'gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, readFb)',
  },
  {
    name: 'rasterizer discard left on for the draw',
    find: "'DITHER', 'RASTERIZER_DISCARD'] as const",
    replace: "'DITHER'] as const",
  },
  {
    name: 'ImageData taken for a plane',
    find: "return 'data' in source && (source as { data: unknown }).data instanceof Uint8Array",
    replace: "return 'data' in source",
  },
  {
    name: 'readback trimming what it is asked for',
    find: 'cached[k] = cached[k].filter((b) => rects[k].some((r) => contains(b.rect, r)) || ++others <= READ_BACKS_PER_LEVEL)',
    replace: 'cached[k] = cached[k].slice(0, READ_BACKS_PER_LEVEL + 0 * others)',
  },
  {
    name: 'readback kept across timesteps',
    find: 'if (!this.readBacks || this.readBacks.generation !== this.shownGeneration) {',
    replace: 'if (!this.readBacks) {',
  },
  {
    name: 'readback rows counted from the bottom',
    find: 'gl.readPixels(rect.col0, rect.row0, w, h, gl.RGBA',
    replace: 'gl.readPixels(rect.col0, this.layout.tile.height - 1 - rect.row1, w, h, gl.RGBA',
  },
  {
    name: 'readback from the array filling',
    find: 'const shown = this.texture\n    if (!shown || gl.isContextLost()) {',
    replace: 'const shown = this.hasShown && !this.disposed ? this.arrays[this.filling] : null\n    if (!shown || gl.isContextLost()) {',
  },
  {
    name: 'readback a level off',
    find: 'gl.COLOR_ATTACHMENT0, shown, 0, k)',
    replace: 'gl.COLOR_ATTACHMENT0, shown, 0, Math.max(0, k - 1))',
  },
  {
    name: 'readback row length off by one',
    find: '* (b.rect.col1 - b.rect.col0 + 1) + (col - b.rect.col0)]',
    replace: '* (b.rect.col1 - b.rect.col0) + (col - b.rect.col0)]',
  },
  {
    name: 'readback state not restored',
    find: 'if (attached) gl.framebufferTextureLayer(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, null, 0, 0)\n      restore()',
    replace: 'if (attached) gl.framebufferTextureLayer(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, null, 0, 0)',
  },
  {
    name: 'the pack row length not followed after it is first asked',
    find: 'if (value >= 0) values.packRowLength = value',
    replace: 'void value',
  },
  {
    name: 'the unpack row length not followed after it is first asked',
    find: 'if (value >= 0) values.unpackRowLength = value',
    replace: 'void value',
  },
  {
    name: 'the pack alignment not followed after it is first asked',
    find: 'if (value === 1 || value === 2 || value === 4 || value === 8) values.packAlignment = value',
    replace: 'void value',
  },
  // The readout's reads that do not wait (`requestShown`, Phase 4e-3).
  {
    name: 'a read later counting rows from the bottom',
    find: 'gl.readPixels(rect.col0, rect.row0, rect.col1 - rect.col0 + 1, rect.row1 - rect.row0 + 1, gl.RGBA, gl.UNSIGNED_BYTE, offset)',
    replace: 'gl.readPixels(rect.col0, this.layout.tile.height - 1 - rect.row1, rect.col1 - rect.col0 + 1, rect.row1 - rect.row0 + 1, gl.RGBA, gl.UNSIGNED_BYTE, offset)',
  },
  {
    name: 'a read later landing a level off',
    find: 'reads.push({ k, rect, offset: total, bytes })',
    replace: 'reads.push({ k: Math.max(0, k - 1), rect, offset: total, bytes })',
  },
  {
    name: "a read later landing another rectangle's bytes",
    find: 'data[i] = this.readRgba[read.offset + i * 4]',
    replace: 'data[i] = this.readRgba[i * 4]',
  },
  {
    name: 'a read later landing on a timestep gone',
    find: '} else if (cached && cached.generation === batch.generation && batch.generation === this.shownGeneration) {',
    replace: '} else if (cached) {',
  },
  {
    name: 'a read later served before it lands',
    find: "      return this.readShown(rects, margin)\n    }\n    return 'pending'",
    replace: "      return this.readShown(rects, margin)\n    }\n    return this.shownTexels(plan.cached)",
  },
  {
    name: 'the copy-read buffer not put back',
    find: 'if (bound) gl.bindBuffer(gl.COPY_READ_BUFFER, copyBuffer)',
    replace: '',
  },
  {
    name: "a read now made into the page's pixel buffer",
    find: '      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null)\n      gl.pixelStorei(gl.PACK_ALIGNMENT, 4)',
    replace: '      gl.pixelStorei(gl.PACK_ALIGNMENT, 4)',
  },
]

export interface PassFault {
  name: string
  /** Text the substitution replaces in `volumePass.ts`, which must occur exactly once. */
  find: string
  replace: string
}

export const PASS_FAULTS: PassFault[] = [
  {
    name: 'a ray vector left in MapLibre\'s frame',
    find: "gl.uniform3fv(loc('uVolumeRayX'), toMarchFrame(rays.dx))",
    replace: "gl.uniform3fv(loc('uVolumeRayX'), rays.dx)",
  },
  {
    name: 'the camera left in MapLibre\'s frame',
    find: "gl.uniform3fv(loc('uVolumeEye'), toMarchFrame(rays.eye))",
    replace: "gl.uniform3fv(loc('uVolumeEye'), rays.eye)",
  },
  {
    name: 'palette and level table on each other\'s units',
    find: 'bind(UNITS.uVolumeLut, gl.TEXTURE_2D, lut)\n    bind(UNITS.uVolumeLevelLut, gl.TEXTURE_2D, atlas.levelLut)',
    replace: 'bind(UNITS.uVolumeLevelLut, gl.TEXTURE_2D, lut)\n    bind(UNITS.uVolumeLut, gl.TEXTURE_2D, atlas.levelLut)',
  },
  {
    name: 'the state it draws in inherited',
    find: 'for (const cap of [gl.DEPTH_TEST, gl.STENCIL_TEST, gl.SCISSOR_TEST, gl.CULL_FACE, gl.RASTERIZER_DISCARD]) gl.disable(cap)',
    replace: '',
  },
  {
    name: 'the blend equation inherited',
    find: 'gl.blendEquation(gl.FUNC_ADD)',
    replace: '',
  },
  {
    name: 'premultiplied colour blended by its alpha again',
    find: 'gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)',
    replace: 'gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)',
  },
  {
    name: 'the readout\'s ray with y flipped',
    find: 'rays.d0[i] + ndcX * rays.dx[i] + ndcY * rays.dy[i]',
    replace: 'rays.d0[i] + ndcX * rays.dx[i] - ndcY * rays.dy[i]',
  },
  {
    name: 'the readout\'s camera left in MapLibre\'s frame',
    find: 'const origin = at(toMarchFrame(originMl))',
    replace: 'const origin = at(originMl)',
  },
  {
    name: 'the readout naming the sample, not the voxel',
    find: '...texelCentreLatLon(layout.box, texels.width, texels.height, voxel.col, voxel.row),',
    replace: 'lat: r.pick.lat, lon: r.pick.lon,',
  },
  {
    name: 'the readout giving the sample\'s height, not the level\'s',
    find: 'heightM: layout.levels[voxel.level].heightM,',
    replace: 'heightM: r.pick.heightM,',
  },
  {
    name: 'the readout with the view set since the draw',
    find: 'drawn.view, (rects)',
    replace: 'this.view, (rects)',
  },
  {
    name: 'the volume drawn without the terrain',
    find: 'const view = { ...this.view, terrainExaggeration: this.terrain }',
    replace: 'const view = { ...this.view, terrainExaggeration: 0 }',
  },
  {
    name: 'the readout with the terrain set since the draw',
    find: 'drawn.view, (rects)',
    replace: '{ ...drawn.view, terrainExaggeration: this.terrain }, (rects)',
  },
  {
    name: 'the readout\'s ground not read first',
    find: '  if (lift) {\n    floorRects = floorFootprint(',
    replace: '  if (false) {\n    floorRects = floorFootprint(',
  },
]

/** Apply a fault's substitution, refusing one whose text is not there exactly once. */
export function applyFault(text: string, fault: { name: string; find?: string; replace?: string } | null, where: string): string {
  if (!fault?.find) return text
  const n = text.split(fault.find).length - 1
  if (n !== 1) throw new Error(`fault "${fault.name}": its text occurs ${n} times in ${where}, not once`)
  return text.replace(fault.find, fault.replace ?? '')
}
