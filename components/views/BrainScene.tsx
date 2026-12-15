"use client";

import { useMemo, useRef } from "react";
import * as THREE from "three";
import { Canvas, useFrame, useLoader } from "@react-three/fiber";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import {
  mulberry32,
  regionColor,
  regionOfType,
  stableHash,
  type BrainEdge,
  type BrainNode,
  type RegionKey,
} from "./brain-ui";

const REGION_LAYOUT: Record<
  RegionKey,
  { c: [number, number, number]; s: [number, number, number]; count: number }
> = {
  frontal: { c: [0, 2.15, 0.95], s: [0.8, 0.45, 0.35], count: 24 },
  parietal: { c: [0, 2.62, 0], s: [0.85, 0.25, 0.8], count: 18 },
  temporal: { c: [0, 1.72, 0.05], s: [1.0, 0.35, 0.75], count: 22 },
  occipital: { c: [0, 2.0, -0.95], s: [0.8, 0.45, 0.35], count: 18 },
  cerebellum: { c: [0, 1.42, -0.6], s: [0.45, 0.2, 0.3], count: 8 },
};

type SceneNode = {
  path: string;
  title: string;
  region: RegionKey;
  color: string;
  hub: boolean;
  p: THREE.Vector3;
};

type Projected = { sx: number; sy: number; behind: boolean; region: RegionKey };

type ProjectionStore = {
  nodeEls: Map<string, SVGGElement>;
  edgeEls: Map<number, SVGLineElement>;
  projected: Map<string, Projected>;
  dimmed: Set<RegionKey>;
  selectedPath: string | null;
};

function BrainRig({
  sceneNodes,
  edges,
  storeRef,
}: {
  sceneNodes: SceneNode[];
  edges: BrainEdge[];
  storeRef: { current: ProjectionStore };
}) {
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
  const v = useMemo(() => new THREE.Vector3(), []);
  const reduced = useMemo(
    () => typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches,
    [],
  );

  useFrame((state) => {
    const group = ref.current;
    if (!group) return;
    const elapsed = state.clock.elapsedTime;
    group.rotation.y = reduced ? 0.6 : elapsed * 0.12;
    group.position.y = reduced ? 0 : Math.sin(elapsed * 0.6) * 0.03;
    group.updateMatrixWorld();

    const store = storeRef.current;
    if (!store) return;
    const w = state.size.width || 1;
    const h = state.size.height || 1;
    for (const n of sceneNodes) {
      v.copy(n.p);
      group.localToWorld(v);
      v.project(state.camera);
      const sx = (v.x * 0.5 + 0.5) * w;
      const sy = (-v.y * 0.5 + 0.5) * h;
      const behind = v.z > 1;
      store.projected.set(n.path, { sx, sy, behind, region: n.region });
      const el = store.nodeEls.get(n.path);
      if (el) {
        el.setAttribute("transform", `translate(${sx.toFixed(1)} ${sy.toFixed(1)})`);
        const dim = store.dimmed.has(n.region);
        el.style.opacity = behind ? "0.18" : dim ? "0.1" : "1";
      }
    }
    for (let i = 0; i < edges.length; i++) {
      const e = edges[i];
      const a = store.projected.get(e.source);
      const b = store.projected.get(e.target);
      const line = store.edgeEls.get(i);
      if (!line || !a || !b) continue;
      line.setAttribute("x1", a.sx.toFixed(1));
      line.setAttribute("y1", a.sy.toFixed(1));
      line.setAttribute("x2", b.sx.toFixed(1));
      line.setAttribute("y2", b.sy.toFixed(1));
      const dim = store.dimmed.has(a.region) || store.dimmed.has(b.region);
      line.style.opacity = dim ? "" : a.behind || b.behind ? "0.15" : "1";
    }
  });

  return (
    <group ref={ref}>
      <primitive object={scene} />
    </group>
  );
}

/** Brain Atlas: hologram GLB + real vault notes projected as an SVG overlay each frame. */
export default function BrainScene({
  nodes,
  edges,
  dimmed,
  selectedPath,
  onSelect,
  onOpenNote,
}: {
  nodes: BrainNode[];
  edges: BrainEdge[];
  dimmed: Set<RegionKey>;
  selectedPath: string | null;
  onSelect: (path: string) => void;
  onOpenNote: (path: string) => void;
}) {
  const storeRef = useRef<ProjectionStore>({
    nodeEls: new Map(),
    edgeEls: new Map(),
    projected: new Map(),
    dimmed,
    selectedPath,
  });
  storeRef.current.dimmed = dimmed;
  storeRef.current.selectedPath = selectedPath;

  const sceneNodes = useMemo<SceneNode[]>(() => {
    const hubPaths = new Set(
      [...nodes]
        .sort((a, b) => b.degree - a.degree || b.confidence - a.confidence || a.title.localeCompare(b.title))
        .slice(0, 6)
        .map((n) => n.path),
    );
    return nodes.map((n) => {
      const region = regionOfType(n.type);
      const layout = REGION_LAYOUT[region];
      const rnd = mulberry32(stableHash(`${n.path}:atlas`));
      const p = new THREE.Vector3(
        layout.c[0] + (rnd() - 0.5) * 2 * layout.s[0],
        layout.c[1] + (rnd() - 0.5) * 2 * layout.s[1],
        layout.c[2] + (rnd() - 0.5) * 2 * layout.s[2],
      );
      return {
        path: n.path,
        title: n.title,
        region,
        color: regionColor(n.type),
        hub: hubPaths.has(n.path),
        p,
      };
    });
  }, [nodes]);

  const regionByPath = useMemo(
    () => new Map(sceneNodes.map((n) => [n.path, n.region])),
    [sceneNodes],
  );

  return (
    <div className="brain3dwrap">
      <Canvas
        camera={{ position: [0, 2.35, 4.05], fov: 38, near: 0.1, far: 100 }}
        dpr={[1, 1.5]}
        gl={{ antialias: true, alpha: true }}
        style={{ position: "absolute", inset: 0 }}
        onCreated={({ camera }) => {
          camera.position.set(0, 2.35, 4.05);
          camera.lookAt(0, 2.0, 0);
        }}
      >
        <hemisphereLight args={[0x8fb4d8, 0x04050a, 0.85]} />
        <directionalLight position={[3, 6, 4]} intensity={1.5} />
        <BrainRig sceneNodes={sceneNodes} edges={edges} storeRef={storeRef} />
      </Canvas>
      <svg className="brainoverlay" role="group" aria-label="Brain note nodes">
        {edges.map((e, i) => {
          const sr = regionByPath.get(e.source);
          const tr = regionByPath.get(e.target);
          const edgeDim = Boolean((sr && dimmed.has(sr)) || (tr && dimmed.has(tr)));
          return (
            <line
              key={`${e.source}\u0000${e.target}`}
              className={`bedge${edgeDim ? " dim" : ""}`}
              ref={(el) => {
                if (el) storeRef.current.edgeEls.set(i, el);
                else storeRef.current.edgeEls.delete(i);
              }}
            />
          );
        })}
        {sceneNodes.map((n) => (
          <g
            key={n.path}
            className={`bnode${n.hub ? " hub" : ""}${selectedPath === n.path ? " sel" : ""}${dimmed.has(n.region) ? " dim" : ""}`}
            ref={(el) => {
              if (el) storeRef.current.nodeEls.set(n.path, el);
              else storeRef.current.nodeEls.delete(n.path);
            }}
            tabIndex={0}
            role="button"
            aria-label={n.title}
            onClick={(e) => {
              e.stopPropagation();
              onSelect(n.path);
            }}
            onDoubleClick={(e) => {
              e.stopPropagation();
              onOpenNote(n.path);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                onSelect(n.path);
              }
            }}
          >
            {n.hub && <circle r={11} fill={n.color} className="glowpulse" />}
            {selectedPath === n.path && (
              <circle
                className="selring"
                r={n.hub ? 9.5 : 7.5}
                fill="none"
                stroke="#fff"
                strokeWidth={1.2}
              />
            )}
            <circle r={n.hub ? 4.6 : 2.7} fill={n.color} />
            <text className="nlbl" x={n.hub ? 11.6 : 9} y={4}>
              {n.title}
            </text>
          </g>
        ))}
      </svg>
    </div>
  );
}
