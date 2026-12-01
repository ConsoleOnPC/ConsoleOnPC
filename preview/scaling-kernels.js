'use strict';

// Each WebGL2 fragment part defines scaleSample(image, uv) for an opaque SDR source
// with LINEAR filtering and CLAMP_TO_EDGE. The caller owns compilation and textures.
const consoleOnPCScaling = (() => {
  const fragments = Object.freeze({
    bilinear: `
vec3 scaleSample(sampler2D image, vec2 uv) {
  return texture(image, uv).rgb;
}`,
    // Keys' cubic convolution (a = -0.5). Two adjacent positive taps share
    // one hardware bilinear lookup, giving nine lookups for a 4x4 footprint.
    // https://doi.org/10.1109/TASSP.1981.1163711
    'catmull-rom': `
vec4 cubicWeights(float t) {
  float t2 = t * t;
  float t3 = t2 * t;
  return vec4(-.5*t + t2 - .5*t3, 1.0 - 2.5*t2 + 1.5*t3,
              .5*t + 2.0*t2 - 1.5*t3, -.5*t2 + .5*t3);
}

vec3 scaleSample(sampler2D image, vec2 uv) {
  ivec2 size = textureSize(image, 0);
  vec2 pixel = 1.0 / vec2(size);
  vec2 source = clamp(uv * vec2(size) - .5, vec2(0.0), vec2(size)-1.0);
  vec2 base = floor(source);
  vec2 t = fract(source);
  vec4 wx = cubicWeights(t.x);
  vec4 wy = cubicWeights(t.y);
  float middleX = wx.y + wx.z;
  float middleY = wy.y + wy.z;
  vec3 x = (base.x + vec3(-.5, .5 + wx.z/middleX, 2.5)) * pixel.x;
  vec3 y = (base.y + vec3(-.5, .5 + wy.z/middleY, 2.5)) * pixel.y;
  vec3 row0 = wx.x*texture(image, vec2(x.x,y.x)).rgb
            + middleX*texture(image, vec2(x.y,y.x)).rgb
            + wx.w*texture(image, vec2(x.z,y.x)).rgb;
  vec3 row1 = wx.x*texture(image, vec2(x.x,y.y)).rgb
            + middleX*texture(image, vec2(x.y,y.y)).rgb
            + wx.w*texture(image, vec2(x.z,y.y)).rgb;
  vec3 row2 = wx.x*texture(image, vec2(x.x,y.z)).rgb
            + middleX*texture(image, vec2(x.y,y.z)).rgb
            + wx.w*texture(image, vec2(x.z,y.z)).rgb;

  // Negative lobes can ring at HUD and subtitle edges. Bound the result
  // by the four texels between which the output point falls.
  ivec2 lo = ivec2(base);
  ivec2 hi = min(lo + 1, size - 1);
  vec3 a = texelFetch(image, lo, 0).rgb;
  vec3 b = texelFetch(image, ivec2(hi.x,lo.y), 0).rgb;
  vec3 c = texelFetch(image, ivec2(lo.x,hi.y), 0).rgb;
  vec3 d = texelFetch(image, hi, 0).rgb;
  return clamp(wy.x*row0 + middleY*row1 + wy.w*row2,
               min(min(a,b),min(c,d)), max(max(a,b),max(c,d)));
}`,
    'edge-sharpen': `
float scalingLuma(vec3 color) {
  return dot(color, vec3(.2126, .7152, .0722));
}

vec3 scaleSample(sampler2D image, vec2 uv) {
  vec2 pixel = 1.0 / vec2(textureSize(image, 0));
  vec3 center = texture(image, uv).rgb;
  vec3 left = texture(image, uv-vec2(pixel.x,0)).rgb;
  vec3 right = texture(image, uv+vec2(pixel.x,0)).rgb;
  vec3 down = texture(image, uv-vec2(0,pixel.y)).rgb;
  vec3 up = texture(image, uv+vec2(0,pixel.y)).rgb;
  vec3 low = min(center,min(min(left,right),min(down,up)));
  vec3 high = max(center,max(max(left,right),max(down,up)));
  float range = scalingLuma(high-low);
  // Suppress sharpening in near-flat noise and taper it on large transitions.
  float strength = .28 * smoothstep(.015,.08,range) * (1.0-.8*smoothstep(.22,.65,range));
  vec3 detail = center - .25*(left+right+down+up);
  return clamp(center + strength*detail,low,high);
}`
  });

  const candidates = ['catmull-rom', 'edge-sharpen'];

  // Compile each advanced mode in isolation. The baseline is the renderer's
  // existing program and remains available if an optional variant fails.
  function prepare(compile, baseline) {
    const programs = new Map();
    const unavailable = {};
    for (const mode of candidates) {
      try {
        const program = compile(mode, fragments[mode]);
        if (!program) throw new Error('Compiler returned no program');
        programs.set(mode, program);
      } catch (error) {
        unavailable[mode] = String(error?.message ?? error);
      }
    }

    function select(requested, sourceWidth, sourceHeight, outputWidth, outputHeight) {
      const dimensions = [sourceWidth, sourceHeight, outputWidth, outputHeight];
      const upscaling = dimensions.every(value => Number.isInteger(value) && value > 0)
        && outputWidth >= sourceWidth && outputHeight >= sourceHeight
        && (outputWidth > sourceWidth || outputHeight > sourceHeight);
      if (requested === 'bilinear') return { mode: 'bilinear', program: baseline, reason: 'requested' };
      if (!upscaling) return { mode: 'bilinear', program: baseline, reason: 'no-upscale' };
      if (!programs.has(requested)) return { mode: 'bilinear', program: baseline, reason: 'unavailable' };
      return { mode: requested, program: programs.get(requested), reason: 'upscaling' };
    }

    return { select, unavailable: Object.freeze(unavailable) };
  }

  return Object.freeze({ fragments, prepare });
})();
