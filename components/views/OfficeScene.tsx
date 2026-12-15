import { useEffect, useMemo, useRef } from "react";
import * as THREE from "three";
import { Canvas, useFrame, useLoader } from "@react-three/fiber";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import * as SkeletonUtils from "three/examples/jsm/utils/SkeletonUtils.js";

const BASE = "/3d/office/";

export type RobotState = "working" | "waiting" | "queued" | "idle";

export type NotePulse = {
  id: number;
  dir: "to_brain" | "to_room";
  roomSlug: string;
};

export type RobotLayout = {
  position: [number, number, number];
  rotY: number;
  color: string;
};

const ROBOT_LAYOUT: Record<string, RobotLayout> = {
  coding: { position: [-3.55, 0.58, -3.55], rotY: -135, color: "#7cc4f5" },
  content: { position: [3.55, 0.58, -3.55], rotY: 135, color: "#f7b894" },
  research: { position: [0, 0.58, 3.65], rotY: 0, color: "#8ce0bd" },
};

const ROBOT_HEAD_Y = 1.55;
const BRAIN_POS: [number, number, number] = [0, 2.05, 0];

const CLIP_BY_STATE: Record<RobotState, string> = {
  working: "AN_AgentBot_Work",
  waiting: "AN_AgentBot_Break",
  queued: "AN_AgentBot_Walk",
  idle: "AN_AgentBot_Idle",
};

function prep(root: THREE.Object3D) {
  root.traverse((o) => {
    if ((o as THREE.Mesh).isMesh) {
      const mesh = o as THREE.Mesh;
      mesh.receiveShadow = true;
      mesh.frustumCulled = false;
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      for (const m of mats) {
        if (m && "envMapIntensity" in m) (m as THREE.MeshStandardMaterial).envMapIntensity = 0.5;
      }
    }
  });
  return root;
}

function BrainRig({ reducedMotion }: { reducedMotion: boolean }) {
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
    if (document.hidden || !ref.current || reducedMotion) return;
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

function AgentRobot({
  layout,
  state,
  reducedMotion,
}: {
  layout: RobotLayout;
  state: RobotState;
  reducedMotion: boolean;
}) {
  const gltf = useLoader(GLTFLoader, BASE + "agent_robot_v1_rigged.glb");
  const group = useRef<THREE.Group>(null);

  const { model, mixer, actions } = useMemo(() => {
    const model = prep(SkeletonUtils.clone(gltf.scene));
    model.traverse((o) => {
      if ((o as THREE.Mesh).isMesh) {
        const mesh = o as THREE.Mesh;
        const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
        mesh.material = Array.isArray(mesh.material)
          ? mats.map((m) => m.clone())
          : mats[0]?.clone() ?? mesh.material;
      }
    });
    const mixer = new THREE.AnimationMixer(model);
    const actions: Record<string, THREE.AnimationAction> = {};
    for (const clip of gltf.animations) {
      const action = mixer.clipAction(clip);
      action.setLoop(THREE.LoopRepeat, Infinity);
      actions[clip.name] = action;
    }
    return { model, mixer, actions };
  }, [gltf]);

  const current = useRef<THREE.AnimationAction | null>(null);

  useEffect(() => {
    const clipName = CLIP_BY_STATE[state] ?? CLIP_BY_STATE.idle;
    const next = actions[clipName] ?? actions[CLIP_BY_STATE.idle];
    if (!next) return;
    if (current.current === next) return;
    const prev = current.current;
    next.reset();
    next.enabled = true;
    next.setEffectiveTimeScale(1);
    next.setEffectiveWeight(1);
    next.play();
    if (prev && prev !== next) {
      prev.crossFadeTo(next, 0.25, false);
    }
    current.current = next;
  }, [actions, state]);

  useEffect(() => {
    mixer.timeScale = reducedMotion ? 0 : 1;
  }, [mixer, reducedMotion]);

  useFrame((_, delta) => {
    if (document.hidden) return;
    mixer.update(Math.min(delta, 0.1));
  });

  const ringColor = layout.color;
  return (
    <group ref={group} position={layout.position} rotation={[0, THREE.MathUtils.degToRad(layout.rotY), 0]}>
      <primitive object={model} />
      {state !== "idle" && (
        <mesh position={[0, 0.02, 0]} rotation={[-Math.PI / 2, 0, 0]}>
          <ringGeometry args={[0.42, 0.52, 32]} />
          <meshBasicMaterial color={ringColor} transparent opacity={state === "working" ? 0.65 : 0.35} />
        </mesh>
      )}
    </group>
  );
}

function Robots({
  robots,
  reducedMotion,
}: {
  robots: Record<string, RobotState>;
  reducedMotion: boolean;
}) {
  return (
    <>
      {Object.entries(ROBOT_LAYOUT).map(([slug, layout]) => (
        <AgentRobot
          key={slug}
          layout={layout}
          state={robots[slug] ?? "idle"}
          reducedMotion={reducedMotion}
        />
      ))}
    </>
  );
}

function NoteToken({
  pulse,
  reducedMotion,
}: {
  pulse: NotePulse;
  reducedMotion: boolean;
}) {
  const ref = useRef<THREE.Mesh>(null);
  const layout = ROBOT_LAYOUT[pulse.roomSlug];
  const from = useMemo<THREE.Vector3>(() => {
    if (!layout) return new THREE.Vector3(0, 1.2, 0);
    return new THREE.Vector3(layout.position[0], layout.position[1] + ROBOT_HEAD_Y, layout.position[2]);
  }, [layout]);
  const to = useMemo(() => new THREE.Vector3(...BRAIN_POS), []);
  const control = useMemo(
    () =>
      new THREE.Vector3(
        (from.x + to.x) * 0.45,
        Math.max(from.y, to.y) + 1.5,
        (from.z + to.z) * 0.45,
      ),
    [from, to],
  );
  const born = useRef<number | null>(null);
  const tmp = useMemo(() => new THREE.Vector3(), []);
  const color = layout?.color ?? "#f2c230";

  useFrame((state) => {
    const mesh = ref.current;
    if (!mesh) return;
    if (born.current === null) born.current = state.clock.elapsedTime;
    const elapsed = state.clock.elapsedTime - born.current;
    const duration = reducedMotion ? 0.01 : 1.45;
    const t = THREE.MathUtils.clamp(elapsed / duration, 0, 1);
    const e = t * t * (3 - 2 * t);
    const start = pulse.dir === "to_brain" ? from : to;
    const end = pulse.dir === "to_brain" ? to : from;
    const a = tmp.copy(start).lerp(control, e);
    const b = new THREE.Vector3().copy(control).lerp(end, e);
    a.lerp(b, e);
    mesh.position.copy(a);
    const s = Math.sin(Math.PI * t) * 0.16 + 0.04;
    mesh.scale.setScalar(s / 0.12);
  });

  return (
    <mesh ref={ref} position={from}>
      <sphereGeometry args={[0.12, 16, 16]} />
      <meshBasicMaterial color={color} transparent opacity={0.9} />
    </mesh>
  );
}

function DriftCamera({ reducedMotion }: { reducedMotion: boolean }) {
  useFrame((state) => {
    if (document.hidden || reducedMotion) return;
    const t = state.clock.elapsedTime;
    const a = Math.sin(t * 0.07) * 0.16;
    state.camera.position.set(5 + Math.sin(a) * 6, 15.5 + Math.sin(t * 0.11) * 0.5, 20.5);
    state.camera.lookAt(0, 0.3, 0.8);
  });
  return null;
}

export default function OfficeScene({
  robots = {},
  pulses = [],
  reducedMotion = false,
}: {
  robots?: Record<string, RobotState>;
  pulses?: NotePulse[];
  reducedMotion?: boolean;
}) {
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
      <BrainRig reducedMotion={reducedMotion} />
      <RoomModel file="room_coding.glb" rotY={45} pos={[-6.2, 0, -6.2]} />
      <RoomModel file="room_content.glb" rotY={-45} pos={[6.2, 0, -6.2]} />
      <RoomModel file="room_research.glb" rotY={180} pos={[0, 0, 8.77]} />
      <pointLight position={[-6.2, 2.6, -6.2]} intensity={9} distance={9} decay={2} color={0xffe6c8} />
      <pointLight position={[6.2, 2.6, -6.2]} intensity={9} distance={9} decay={2} color={0xffe6c8} />
      <pointLight position={[0, 2.6, 8.77]} intensity={9} distance={9} decay={2} color={0xffe6c8} />
      <Robots robots={robots} reducedMotion={reducedMotion} />
      {pulses.map((pulse) => (
        <NoteToken key={pulse.id} pulse={pulse} reducedMotion={reducedMotion} />
      ))}
      <DriftCamera reducedMotion={reducedMotion} />
    </Canvas>
  );
}
