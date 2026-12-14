"use client";

import { useMemo, useRef } from "react";
import * as THREE from "three";
import { Canvas, useFrame, useLoader } from "@react-three/fiber";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";

function BrainRig() {
  const gltf = useLoader(GLTFLoader, "/3d/office/brain_hologram_v1.glb");
  const ref = useRef<THREE.Group>(null);
  const scene = useMemo(() => {
    const g = new THREE.Group();
    const brain = gltf.scene;
    brain.scale.setScalar(1.425);
    brain.rotation.y = THREE.MathUtils.degToRad(-90);
    brain.updateMatrixWorld(true);
    const bb = new THREE.Box3().setFromObject(brain);
    const bc = new THREE.Vector3();
    bb.getCenter(bc);
    brain.position.y += 1.28 - bb.min.y;
    brain.position.x -= bc.x;
    brain.position.z -= bc.z;
    g.add(brain);
    return g;
  }, [gltf]);
  useFrame((state) => {
    if (document.hidden || !ref.current) return;
    ref.current.rotation.y = state.clock.elapsedTime * 0.12;
    ref.current.position.y = Math.sin(state.clock.elapsedTime * 0.6) * 0.03;
  });
  return (
    <group ref={ref}>
      <primitive object={scene} />
    </group>
  );
}

export default function BrainScene() {
  return (
    <Canvas
      camera={{ position: [0, 2.35, 4.05], fov: 38, near: 0.1, far: 100 }}
      dpr={[1, 1.5]}
      gl={{ antialias: true, alpha: true }}
      style={{ position: "absolute", inset: 0 }}
    >
      <hemisphereLight args={[0x8fb4d8, 0x04050a, 0.85]} />
      <directionalLight position={[3, 6, 4]} intensity={1.5} />
      <BrainRig />
    </Canvas>
  );
}
