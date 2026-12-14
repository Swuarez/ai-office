"use client";

import { useEffect, useMemo, useRef } from "react";
import * as THREE from "three";
import { Canvas, useFrame, useLoader } from "@react-three/fiber";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";

const BASE = "/3d/office/";

function prep(root: THREE.Object3D) {
  root.traverse((o) => {
    if ((o as THREE.Mesh).isMesh) {
      const mesh = o as THREE.Mesh;
      mesh.receiveShadow = true;
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      for (const m of mats) {
        if (m && "envMapIntensity" in m) (m as THREE.MeshStandardMaterial).envMapIntensity = 0.5;
      }
    }
  });
  return root;
}

function BrainRig() {
  const gltf = useLoader(GLTFLoader, BASE + "brain_hologram_v1.glb");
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
    ref.current.rotation.y = state.clock.elapsedTime * 0.05;
  });
  return <group ref={ref}>{scene.children.length ? <primitive object={scene} /> : null}</group>;
}

function RoomModel({ file, rotY, pos }: { file: string; rotY: number; pos: [number, number, number] }) {
  const gltf = useLoader(GLTFLoader, BASE + file);
  const scene = useMemo(() => prep(gltf.scene), [gltf]);
  return (
    <group position={pos} rotation={[0, THREE.MathUtils.degToRad(rotY), 0]}>
      <primitive object={scene} />
    </group>
  );
}

function DriftCamera() {
  useFrame((state) => {
    if (document.hidden) return;
    const t = state.clock.elapsedTime;
    const a = Math.sin(t * 0.07) * 0.16;
    state.camera.position.set(5 + Math.sin(a) * 6, 15.5 + Math.sin(t * 0.11) * 0.5, 20.5);
    state.camera.lookAt(0, 0.3, 0.8);
  });
  return null;
}

export default function OfficeScene() {
  const hub = useLoader(GLTFLoader, BASE + "hub_deck.glb");
  const pad = useLoader(GLTFLoader, BASE + "brain_pad_v1.glb");
  const hubScene = useMemo(() => prep(hub.scene), [hub]);
  const padScene = useMemo(() => prep(pad.scene), [pad]);
  useEffect(() => {
    // pause RAF churn when tab hidden handled inside useFrame guards
  }, []);
  return (
    <Canvas
      camera={{ position: [5, 15.5, 20.5], fov: 36, near: 0.1, far: 200 }}
      dpr={[1, 1.5]}
      gl={{ antialias: true, alpha: true }}
      style={{ position: "absolute", inset: 0 }}
    >
      <hemisphereLight args={[0x8fb4d8, 0x04050a, 0.85]} />
      <directionalLight position={[6, 12, 8]} intensity={1.8} />
      <directionalLight position={[-8, 5, -6]} intensity={0.5} color={0x7cc4f5} />
      <primitive object={hubScene} />
      <primitive object={padScene} />
      <BrainRig />
      <RoomModel file="room_coding.glb" rotY={45} pos={[-6.2, 0, -6.2]} />
      <RoomModel file="room_content.glb" rotY={-45} pos={[6.2, 0, -6.2]} />
      <RoomModel file="room_research.glb" rotY={180} pos={[0, 0, 8.77]} />
      <pointLight position={[-6.2, 2.6, -6.2]} intensity={9} distance={9} decay={2} color={0xffe6c8} />
      <pointLight position={[6.2, 2.6, -6.2]} intensity={9} distance={9} decay={2} color={0xffe6c8} />
      <pointLight position={[0, 2.6, 8.77]} intensity={9} distance={9} decay={2} color={0xffe6c8} />
      <DriftCamera />
    </Canvas>
  );
}
