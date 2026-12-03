// First-person elf: movement, crouch, jump, mantling onto furniture, footsteps
// (surface-aware audio + AI noise), head bob and the candy-cane wand viewmodel.

import * as THREE from 'three';
import type { Input } from '../core/input';
import { audio } from '../core/audio';
import { settings } from '../core/settings';
import { F, type PhysicsWorld, type Surface } from '../world/physics';
import { cloneModel } from '../core/assets';

export const ELF = {
  radius: 0.2,
  height: 1.0,
  crouchHeight: 0.62,
  eye: 0.86,
  crouchEye: 0.5,
  walk: 2.5,
  sprint: 4.3,
  crouch: 1.3,
  jump: 4.5,
  gravity: 13,
  step: 0.32,
};

const STEP_NOISE: Record<Surface, number> = { wood: 3.2, tile: 3.6, carpet: 1.6, soft: 1.2, snow: 2.2 };
const STEP_SOUND: Record<Surface, string> = { wood: 'sfx/step_wood', tile: 'sfx/step_concrete', carpet: 'sfx/step_carpet', soft: 'sfx/step_carpet', snow: 'sfx/step_snow' };

export interface PlayerHooks {
  noise: (pos: THREE.Vector3, radius: number, kind: import('./events').NoiseKind) => void;
  creakAt: (x: number, z: number) => boolean;
}

export class Player {
  pos = new THREE.Vector3();
  vel = new THREE.Vector3();
  yaw = 0;
  pitch = 0;
  grounded = true;
  crouched = false;
  sprinting = false;
  camera: THREE.PerspectiveCamera;
  /** smoothed eye height */
  private eyeH = ELF.eye;
  private bob = 0;
  private bobAmt = 0;
  private landDip = 0;
  private stepDist = 0;
  private mantle: { from: THREE.Vector3; to: THREE.Vector3; t: number } | null = null;
  surface: Surface = 'wood';
  frozen = false;
  /** horizontal speed this frame */
  speed = 0;
  moveIntent = 0;
  viewmodel = new THREE.Group();
  private wand: THREE.Group;
  private hand: THREE.Group;
  private wandTip: THREE.Mesh;
  wandGlow = new THREE.Color(0xffe9a8);
  private castAnim = 0;
  private fovKick = 0;
  carryAnchor = new THREE.Object3D();
  private lastCreak = '';
  private fallStartY = 0;
  hideBox = false;

  constructor(private world: PhysicsWorld, private input: Input, private hooks: PlayerHooks) {
    this.camera = new THREE.PerspectiveCamera(settings.fov, window.innerWidth / window.innerHeight, 0.06, 160);
    this.camera.rotation.order = 'YXZ';
    // viewmodel: green elf mitten holding a candy-cane wand
    this.hand = new THREE.Group();
    const mitten = new THREE.Mesh(new THREE.BoxGeometry(0.045, 0.04, 0.06), new THREE.MeshStandardMaterial({ color: 0x2e8b57, roughness: 0.8 }));
    const cuff = new THREE.Mesh(new THREE.BoxGeometry(0.052, 0.046, 0.025), new THREE.MeshStandardMaterial({ color: 0xc0182c, roughness: 0.9 }));
    cuff.position.z = 0.04;
    const fur = new THREE.Mesh(new THREE.BoxGeometry(0.058, 0.052, 0.012), new THREE.MeshStandardMaterial({ color: 0xf6f1e8, roughness: 1 }));
    fur.position.z = 0.056;
    this.hand.add(mitten, cuff, fur);
    this.hand.scale.setScalar(0.8);
    this.wand = new THREE.Group();
    try {
      const cane = cloneModel('holiday/candyCane');
      cane.scale.setScalar(0.42);
      cane.position.set(0, -0.02, 0);
      this.wand.add(cane);
    } catch { /* model missing: fallback stick */ }
    this.wandTip = new THREE.Mesh(new THREE.SphereGeometry(0.012, 10, 8), new THREE.MeshStandardMaterial({ color: 0, emissive: this.wandGlow, emissiveIntensity: 4 }));
    this.wandTip.position.set(-0.012, 0.1, 0);
    this.wand.add(this.wandTip);
    this.wand.rotation.x = -0.9;
    this.wand.position.set(0, 0.02, -0.03);
    this.hand.add(this.wand);
    this.viewmodel.add(this.hand);
    this.viewmodel.position.set(0.19, -0.17, -0.34);
    this.viewmodel.traverse((o) => { if ((o as THREE.Mesh).isMesh) { (o as THREE.Mesh).castShadow = false; (o as THREE.Mesh).renderOrder = 10; } });
    this.camera.add(this.viewmodel);
    this.carryAnchor.position.set(0.02, -0.1, -0.38);
    this.camera.add(this.carryAnchor);
  }

  get height() { return this.crouched ? ELF.crouchHeight : ELF.height; }
  get eyePos() { return this.camera.position; }
  get chest() { return new THREE.Vector3(this.pos.x, this.pos.y + this.height * 0.6, this.pos.z); }

  spawn(x: number, z: number, rotDeg: number) {
    this.pos.set(x, 0, z);
    const g = this.world.groundHeight(x, z, ELF.radius, 2, 2);
    this.pos.y = g.y;
    this.yaw = THREE.MathUtils.degToRad(rotDeg) + Math.PI;
    this.pitch = 0;
    this.vel.set(0, 0, 0);
    this.updateCamera(0);
  }

  /**
   * This frame's mouse look as [yaw, pitch] deltas with sensitivity and invert-Y
   * applied. Every camera mode (walking, hiding, morph, second sight) uses it.
   */
  lookDelta(base = 0.0022): [number, number] {
    const s = base * settings.sensitivity;
    return [-this.input.mouseDX * s, -this.input.mouseDY * s * (settings.invertY ? -1 : 1)];
  }

  look() {
    const [dy, dp] = this.lookDelta();
    this.yaw += dy;
    this.pitch = THREE.MathUtils.clamp(this.pitch + dp, -1.45, 1.45);
  }

  forward() {
    return new THREE.Vector3(-Math.sin(this.yaw), 0, -Math.cos(this.yaw));
  }
  lookDir() {
    const d = new THREE.Vector3();
    this.camera.getWorldDirection(d);
    return d;
  }

  cast() { this.castAnim = 1; }

  update(dt: number, canMove: boolean) {
    const inp = this.input;
    // crouch
    const crouchKey = inp.wasPressed('KeyQ') || inp.wasPressed('KeyC') || inp.wasPressed('ControlLeft');
    if (settings.crouchToggle) {
      if (crouchKey && canMove) this.tryCrouch(!this.crouched);
    } else if (canMove) {
      this.tryCrouch(inp.anyDown('KeyQ', 'KeyC', 'ControlLeft'));
    }

    let mx = 0, mz = 0;
    if (canMove && !this.frozen) {
      if (inp.isDown('KeyW') || inp.isDown('ArrowUp')) mz += 1;
      if (inp.isDown('KeyS') || inp.isDown('ArrowDown')) mz -= 1;
      if (inp.isDown('KeyA') || inp.isDown('ArrowLeft')) mx -= 1;
      if (inp.isDown('KeyD') || inp.isDown('ArrowRight')) mx += 1;
    }
    const len = Math.hypot(mx, mz);
    this.moveIntent = len > 0 ? 1 : 0;
    this.sprinting = canMove && inp.isDown('ShiftLeft') && mz > 0 && !this.crouched && !this.hideBox;
    const maxSp = this.hideBox ? 0.9 : this.crouched ? ELF.crouch : this.sprinting ? ELF.sprint : ELF.walk;
    const fwd = this.forward();
    const right = new THREE.Vector3(-fwd.z, 0, fwd.x);
    const wish = new THREE.Vector3().addScaledVector(fwd, mz).addScaledVector(right, mx);
    if (len > 0) wish.normalize().multiplyScalar(maxSp);

    if (this.mantle) {
      this.updateMantle(dt);
      this.updateCamera(dt);
      return;
    }

    const accel = this.grounded ? 14 : 3;
    this.vel.x += (wish.x - this.vel.x) * Math.min(1, accel * dt);
    this.vel.z += (wish.z - this.vel.z) * Math.min(1, accel * dt);

    // jump / mantle
    if (canMove && inp.wasPressed('Space') && !this.hideBox) {
      if (!this.tryMantle()) {
        if (this.grounded) {
          this.vel.y = ELF.jump * (this.crouched ? 0.7 : 1);
          this.grounded = false;
          this.fallStartY = this.pos.y;
          audio.play('sfx/cloth', { volume: 0.35 });
        }
      }
    }
    // auto-mantle while airborne and pushing into a ledge
    if (!this.grounded && this.vel.y < 1.5 && mz > 0 && canMove) this.tryMantle(true);

    this.vel.y -= ELF.gravity * dt;
    const next = this.pos.clone().addScaledVector(this.vel, dt);
    // vertical
    const ground = this.world.groundHeight(next.x, next.z, ELF.radius, this.pos.y, ELF.step);
    const ceil = this.world.ceilingHeight(next.x, next.z, ELF.radius, this.pos.y + 0.05);
    if (next.y + this.height > ceil) {
      next.y = ceil - this.height;
      if (this.vel.y > 0) this.vel.y = 0;
    }
    if (next.y <= ground.y) {
      if (!this.grounded) this.onLand(this.fallStartY - ground.y, ground.surface ?? 'wood');
      next.y = ground.y;
      this.vel.y = 0;
      this.grounded = true;
      this.surface = ground.surface ?? 'wood';
    } else if (next.y > ground.y + 0.05) {
      if (this.grounded) this.fallStartY = this.pos.y;
      this.grounded = false;
    } else {
      next.y = ground.y; // snap down small steps
    }
    // horizontal collisions
    this.world.moveCylinder(next, ELF.radius, this.height, ELF.step);
    const prev = this.pos.clone();
    this.pos.copy(next);
    const moved = Math.hypot(this.pos.x - prev.x, this.pos.z - prev.z);
    this.speed = moved / Math.max(dt, 1e-4);
    if (this.grounded && moved > 0.0005) {
      this.stepDist += moved;
      const stride = this.sprinting ? 0.62 : this.crouched ? 0.38 : 0.48;
      if (this.stepDist > stride) {
        this.stepDist = 0;
        this.footstep();
      }
    }
    this.updateCamera(dt);
  }

  private tryCrouch(want: boolean) {
    if (want === this.crouched) return;
    if (!want) {
      // need headroom to stand
      const ceil = this.world.ceilingHeight(this.pos.x, this.pos.z, ELF.radius, this.pos.y + ELF.crouchHeight - 0.05);
      if (ceil < this.pos.y + ELF.height) return;
    }
    this.crouched = want;
    audio.play('sfx/cloth', { volume: 0.25 });
  }

  private tryMantle(auto = false): boolean {
    const fwd = this.forward();
    const probe = this.pos.clone().addScaledVector(fwd, ELF.radius + 0.28);
    const top = this.world.groundHeight(probe.x, probe.z, 0.12, this.pos.y + 1.45, 2);
    const rise = top.y - this.pos.y;
    if (rise < 0.35 || rise > 1.35) return false;
    if (top.collider && top.collider.climbable === false) return false;
    if (auto && rise > 1.1) return false;
    // headroom on top
    const ceil = this.world.ceilingHeight(probe.x, probe.z, ELF.radius * 0.8, top.y + 0.02);
    if (ceil - top.y < ELF.crouchHeight) return false;
    const to = new THREE.Vector3(probe.x, top.y, probe.z);
    // make sure the landing spot itself is free
    const test = to.clone();
    this.world.moveCylinder(test, ELF.radius * 0.9, ELF.crouchHeight, 0.05);
    if (test.distanceTo(to) > 0.2) return false;
    this.mantle = { from: this.pos.clone(), to: test, t: 0 };
    if (ceil - top.y < ELF.height) this.crouched = true;
    this.vel.set(0, 0, 0);
    audio.play('sfx/cloth', { volume: 0.4, rate: 1.2 });
    this.hooks.noise(this.pos, 1.2, 'step');
    return true;
  }

  private updateMantle(dt: number) {
    const m = this.mantle!;
    m.t += dt / 0.38;
    const t = Math.min(1, m.t);
    const e = t * t * (3 - 2 * t);
    this.pos.lerpVectors(m.from, m.to, e);
    // up first, then over
    this.pos.y = m.from.y + (m.to.y - m.from.y) * Math.min(1, e * 1.6);
    this.landDip = Math.sin(t * Math.PI) * 0.06;
    if (t >= 1) {
      this.mantle = null;
      this.grounded = true;
      this.surface = this.world.groundHeight(this.pos.x, this.pos.z, ELF.radius, this.pos.y, 0.1).surface ?? 'wood';
      this.footstep(0.6);
    }
  }

  private onLand(fall: number, surface: Surface) {
    if (fall > 0.45) {
      this.landDip = Math.min(0.18, fall * 0.12);
      const r = Math.min(9, STEP_NOISE[surface] * (0.6 + fall * 0.9));
      this.hooks.noise(this.pos, r, 'land');
      audio.play(STEP_SOUND[surface], { volume: Math.min(1, 0.4 + fall * 0.4), rate: 0.85 });
    }
  }

  private footstep(mult = 1) {
    const surf = this.surface;
    let r = STEP_NOISE[surf] * mult;
    if (this.sprinting) r *= 2.1;
    else if (this.crouched) r *= 0.3;
    // squeaky floorboards!
    const key = `${Math.round(this.pos.x * 2)},${Math.round(this.pos.z * 2)}`;
    if (this.pos.y < 0.05 && this.hooks.creakAt(this.pos.x, this.pos.z) && key !== this.lastCreak) {
      this.lastCreak = key;
      audio.play('sfx/creak', { volume: this.crouched ? 0.35 : 0.8, pos: this.pos });
      r = Math.max(r, this.crouched ? 2.5 : 6);
      this.hooks.noise(this.pos.clone(), r, 'creak');
    } else {
      this.hooks.noise(this.pos.clone(), r, 'step');
    }
    const vol = (this.sprinting ? 0.75 : this.crouched ? 0.22 : 0.45) * (surf === 'carpet' || surf === 'soft' ? 0.7 : 1);
    audio.play(STEP_SOUND[surf], { volume: vol, rate: this.crouched ? 1.15 : 1.05, vary: 0.1 });
  }

  updateCamera(dt: number) {
    const targetEye = this.crouched ? ELF.crouchEye : ELF.eye;
    this.eyeH += (targetEye - this.eyeH) * Math.min(1, dt * 10);
    const moving = this.grounded && this.speed > 0.3;
    this.bobAmt += ((moving && settings.headBob && !settings.reduceMotion ? 1 : 0) - this.bobAmt) * Math.min(1, dt * 6);
    this.bob += dt * (this.sprinting ? 13 : this.crouched ? 6 : 9.5) * (moving ? 1 : 0.3);
    const bobY = Math.sin(this.bob * 2) * 0.022 * this.bobAmt * (this.sprinting ? 1.6 : 1);
    const bobX = Math.cos(this.bob) * 0.012 * this.bobAmt;
    this.landDip *= Math.max(0, 1 - dt * 7);
    const right = new THREE.Vector3(Math.cos(this.yaw), 0, -Math.sin(this.yaw));
    this.camera.position.set(this.pos.x, this.pos.y + this.eyeH + bobY - this.landDip, this.pos.z).addScaledVector(right, bobX);
    this.camera.rotation.set(this.pitch, this.yaw, 0);
    // sprint FOV kick
    this.fovKick += ((this.sprinting && moving ? 6 : 0) - this.fovKick) * Math.min(1, dt * 5);
    const fov = settings.fov + (settings.reduceMotion ? 0 : this.fovKick);
    if (Math.abs(this.camera.fov - fov) > 0.05) {
      this.camera.fov = fov;
      this.camera.updateProjectionMatrix();
    }
    // viewmodel sway
    this.castAnim = Math.max(0, this.castAnim - dt * 3);
    const c = Math.sin(this.castAnim * Math.PI);
    this.viewmodel.position.set(
      0.19 + bobX * 1.5 - this.input.mouseDX * 0.00008,
      -0.17 + bobY * 1.2 + c * 0.05 + this.input.mouseDY * 0.00008 - (this.crouched ? 0.01 : 0),
      -0.34 - c * 0.08,
    );
    this.hand.rotation.set(-c * 0.8, 0.15, -0.1);
    const tm = this.wandTip.material as THREE.MeshStandardMaterial;
    tm.emissive.copy(this.wandGlow);
    tm.emissiveIntensity = 3 + Math.sin(performance.now() * 0.006) * 1 + c * 6;
  }

  /** Line of sight from the eye toward a point (for interaction occlusion). */
  canSee(p: THREE.Vector3) {
    return this.world.lineClear(this.camera.position, p, F.SIGHT);
  }
}
