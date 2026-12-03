// Frees the GPU resources (geometry, materials, textures, shadow maps) held by an
// object tree. Shared resources (cached Kenney models, cached canvas textures)
// are safe to dispose: three.js re-uploads them the next time they are drawn.

import * as THREE from 'three';

function collectTextures(mat: THREE.Material, out: Set<THREE.Texture>) {
  for (const v of Object.values(mat)) {
    if ((v as THREE.Texture | null)?.isTexture) out.add(v as THREE.Texture);
  }
  const uniforms = (mat as THREE.ShaderMaterial).uniforms;
  if (uniforms) {
    for (const u of Object.values(uniforms)) {
      if ((u?.value as THREE.Texture | null)?.isTexture) out.add(u.value as THREE.Texture);
    }
  }
}

export function disposeObject(root: THREE.Object3D) {
  const geometries = new Set<THREE.BufferGeometry>();
  const materials = new Set<THREE.Material>();
  const textures = new Set<THREE.Texture>();
  root.traverse((o) => {
    const m = o as THREE.Mesh;
    if (m.geometry) geometries.add(m.geometry);
    if (m.material) for (const mat of Array.isArray(m.material) ? m.material : [m.material]) materials.add(mat);
    if ((o as THREE.InstancedMesh).isInstancedMesh) (o as THREE.InstancedMesh).dispose();
    if ((o as THREE.Light).isLight) (o as THREE.Light).dispose();
  });
  for (const mat of materials) collectTextures(mat, textures);
  geometries.forEach((g) => g.dispose());
  materials.forEach((m) => m.dispose());
  textures.forEach((t) => t.dispose());
}
