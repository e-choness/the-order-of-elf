// WebGL renderer + post-processing stack:
//   Scene → N8AO ambient occlusion → Bloom → "Stealth" grading (magic states,
//   detection pulse, frost vignette, film grain) → AgX tone mapping → SMAA.

import * as THREE from 'three';
import {
  BlendFunction,
  BloomEffect,
  Effect,
  EffectComposer,
  EffectPass,
  KernelSize,
  RenderPass,
  SMAAEffect,
  SMAAPreset,
  ToneMappingEffect,
  ToneMappingMode,
} from 'postprocessing';
import { N8AOPostPass } from 'n8ao';
import { settings, onSettings, type Quality } from './settings';
import { setViewportHeight } from '../fx/particles';

/**
 * uTime wraps at a multiple of 2π: every animated term in the grading shader uses an
 * integer frequency, so the wrap is seamless and float precision never degrades.
 */
const TIME_WRAP = Math.PI * 2 * 100;

const stealthFrag = /* glsl */ `
uniform float uTime;
uniform float uAlert;      // 0..1 red pulse at screen edges
uniform float uSuspicion;  // 0..1 amber tint
uniform float uInvisible;  // 0..1 shimmer
uniform float uSight;      // 0..1 second sight (teal, fisheye)
uniform float uMorph;      // 0..1 toy-vision (warm, soft)
uniform float uExposure;
uniform float uFade;       // 0..1 fade to black
uniform float uFrost;      // 0..1 frosty corners
uniform float uGrain;
uniform float uHurt;       // flash when caught

float hash(vec2 p){ return fract(sin(dot(p, vec2(12.9898,78.233))) * 43758.5453); }

void mainUv(inout vec2 uv) {
  // Second sight: gentle fisheye bulge, like peering through a snow globe
  vec2 c = uv - 0.5;
  float r2 = dot(c, c);
  uv = 0.5 + c * (1.0 - uSight * 0.22 * r2 * 2.0);
  // Shimmer: heat-haze wobble
  uv += uInvisible * 0.0035 * vec2(sin(uv.y * 40.0 + uTime * 6.0), cos(uv.x * 36.0 + uTime * 5.0));
}

void mainImage(const in vec4 inputColor, const in vec2 uv, out vec4 outputColor) {
  vec3 col = inputColor.rgb * uExposure;
  vec2 c = uv - 0.5;
  float d = length(c * vec2(1.0, 0.8));

  // second sight: teal/silver grade + crystalline edge
  if (uSight > 0.0) {
    float l = dot(col, vec3(0.3, 0.59, 0.11));
    vec3 g = mix(vec3(l) * vec3(0.75, 1.05, 1.15), col, 0.35);
    g += vec3(0.05, 0.12, 0.16) * smoothstep(0.35, 0.7, d);
    col = mix(col, g, uSight);
  }
  // morph: warm toy-box glow, slight posterize
  if (uMorph > 0.0) {
    vec3 p = floor(col * 10.0) / 10.0;
    col = mix(col, p * vec3(1.08, 0.98, 0.86), uMorph * 0.6);
  }
  // shimmer: cool desaturated with sparkles
  if (uInvisible > 0.0) {
    float l = dot(col, vec3(0.3, 0.59, 0.11));
    col = mix(col, vec3(l) * vec3(0.8, 0.95, 1.2), uInvisible * 0.55);
    float sp = step(0.9975, hash(floor(uv * vec2(320.0, 180.0)) + floor(uTime * 8.0)));
    col += sp * uInvisible * vec3(0.6, 0.8, 1.0) * smoothstep(0.2, 0.6, d);
  }
  // suspicion amber + alert red pulse at edges
  float edge = smoothstep(0.38, 0.85, d);
  col = mix(col, col * vec3(1.15, 0.95, 0.7), uSuspicion * edge * 0.6);
  float pulse = 0.65 + 0.35 * sin(uTime * 7.0);
  col = mix(col, vec3(0.9, 0.05, 0.08), uAlert * edge * pulse * 0.55);
  // frost creeping in from the corners
  float frost = smoothstep(0.62, 1.0, d) * (0.85 + 0.15 * sin(uv.x * 40.0 + uv.y * 25.0));
  col = mix(col, vec3(0.75, 0.88, 1.0), frost * uFrost * 0.5);
  // grain
  col += (hash(uv * 1000.0 + uTime) - 0.5) * uGrain;
  col = mix(col, vec3(1.0, 0.95, 0.9), uHurt);
  col *= 1.0 - uFade;
  outputColor = vec4(col, inputColor.a);
}
`;

const STEALTH_DEFAULTS: Record<string, number> = {
  uTime: 0, uAlert: 0, uSuspicion: 0, uInvisible: 0, uSight: 0, uMorph: 0,
  uExposure: 1, uFade: 0, uFrost: 0.35, uGrain: 0.012, uHurt: 0,
};

export class StealthEffect extends Effect {
  constructor() {
    super('StealthEffect', stealthFrag, {
      blendFunction: BlendFunction.NORMAL,
      uniforms: new Map(Object.entries(STEALTH_DEFAULTS).map(([k, v]) => [k, new THREE.Uniform(v)])),
    });
  }
  /** back to neutral grading (no alert tint, spell effects or fade) — keeps the clock running */
  reset() {
    for (const [k, v] of Object.entries(STEALTH_DEFAULTS)) if (k !== 'uTime') this.set(k, v);
  }
  set(name: string, v: number) {
    this.uniforms.get(name)!.value = v;
  }
  get(name: string): number {
    return this.uniforms.get(name)!.value;
  }
}

export class Renderer {
  gl: THREE.WebGLRenderer;
  composer: EffectComposer;
  /** long-lived: the game drives its uniforms; holds no GPU resources of its own */
  stealth: StealthEffect;
  private ao: N8AOPostPass | null = null;
  private renderPass: RenderPass;
  private passes: EffectPass[] = [];
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  quality: Quality;
  canvas: HTMLCanvasElement;

  constructor(container: HTMLElement) {
    this.gl = new THREE.WebGLRenderer({
      antialias: false,
      stencil: false,
      depth: true,
      powerPreference: 'high-performance',
    });
    this.canvas = this.gl.domElement;
    this.canvas.id = 'game-canvas';
    container.appendChild(this.canvas);
    this.gl.outputColorSpace = THREE.SRGBColorSpace;
    this.gl.toneMapping = THREE.NoToneMapping;
    this.gl.shadowMap.enabled = true;
    this.gl.shadowMap.type = THREE.PCFShadowMap;

    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(settings.fov, 16 / 9, 0.06, 160);

    this.composer = new EffectComposer(this.gl, { frameBufferType: THREE.HalfFloatType, multisampling: 0 });
    this.renderPass = new RenderPass(this.scene, this.camera);
    this.stealth = new StealthEffect();
    this.quality = settings.quality;
    this.buildPipeline();
    window.addEventListener('resize', () => this.resize());
    this.resize();
    onSettings((s) => {
      this.camera.fov = s.fov;
      this.camera.updateProjectionMatrix();
      if (s.quality !== this.quality) {
        this.quality = s.quality;
        this.buildPipeline();
        this.resize();
      }
    });
  }

  setScene(scene: THREE.Scene, camera: THREE.PerspectiveCamera) {
    this.scene = scene;
    this.camera = camera;
    camera.fov = settings.fov;
    // a new scene starts with neutral grading: no alert tint or spell left over from a mission
    this.stealth.reset();
    this.buildPipeline();
    this.resize();
  }

  private buildPipeline() {
    this.composer.removeAllPasses();
    this.renderPass.dispose();
    // EffectPass.dispose() also disposes its effects, so every effect except the
    // resource-free stealth grade is created fresh for each pipeline below
    for (const p of this.passes) p.dispose();
    this.ao?.dispose();
    this.passes = [];
    const q = this.quality;
    this.renderPass = new RenderPass(this.scene, this.camera);
    this.composer.addPass(this.renderPass);
    if (q === 'high' || q === 'ultra') {
      this.ao = new N8AOPostPass(this.scene, this.camera, window.innerWidth, window.innerHeight);
      this.ao.configuration.aoRadius = 0.9;
      this.ao.configuration.distanceFalloff = 0.6;
      this.ao.configuration.intensity = 2.6;
      this.ao.configuration.color = new THREE.Color(0x0a0612);
      this.ao.configuration.halfRes = q !== 'ultra';
      this.ao.configuration.aoSamples = q === 'ultra' ? 16 : 10;
      this.ao.configuration.denoiseSamples = q === 'ultra' ? 8 : 4;
      this.ao.configuration.gammaCorrection = false;
      this.composer.addPass(this.ao as any);
    } else {
      this.ao = null;
    }
    if (q !== 'low') {
      const bloom = new BloomEffect({
        intensity: 1.15,
        luminanceThreshold: 0.72,
        luminanceSmoothing: 0.25,
        mipmapBlur: true,
        radius: 0.72,
        kernelSize: KernelSize.LARGE,
      });
      const bp = new EffectPass(this.camera, bloom);
      this.passes.push(bp);
      this.composer.addPass(bp);
    }
    const tone = new ToneMappingEffect({ mode: ToneMappingMode.AGX });
    const grade = new EffectPass(this.camera, this.stealth, tone);
    this.passes.push(grade);
    this.composer.addPass(grade);
    if (q !== 'low') {
      const smaa = new EffectPass(this.camera, new SMAAEffect({ preset: q === 'ultra' ? SMAAPreset.ULTRA : SMAAPreset.HIGH }));
      this.passes.push(smaa);
      this.composer.addPass(smaa);
    }
    this.gl.shadowMap.enabled = q !== 'low';
  }

  get shadowMapSize() {
    return { low: 512, medium: 1024, high: 2048, ultra: 4096 }[this.quality];
  }

  resize() {
    const w = window.innerWidth;
    const h = window.innerHeight;
    const pr = Math.min(window.devicePixelRatio, { low: 0.75, medium: 1, high: 1.5, ultra: 2 }[this.quality]);
    this.gl.setPixelRatio(pr);
    this.gl.setSize(w, h);
    this.composer.setSize(w, h);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    setViewportHeight(h * pr);
  }

  render(dt: number) {
    this.stealth.set('uTime', (this.stealth.get('uTime') + dt) % TIME_WRAP);
    this.composer.render(dt);
  }
}
