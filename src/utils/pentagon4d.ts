export interface Vec4 {
  x: number;
  y: number;
  z: number;
  w: number;
}

export type EdgeKind = "outer" | "inner" | "star" | "strut" | "apex";

export interface ProjectedVertex {
  sx: number;
  sy: number;
  depth: number;
}

export interface PentagonAngles {
  xw: number;
  yw: number;
  xz: number;
  yz: number;
}

export function createPentagon4DGeometry(): {
  vertices: Vec4[];
  edges: [number, number, EdgeKind][];
} {
  const vertices: Vec4[] = [];
  // 0..4: Primary pentagon at w = +0.65
  for (let i = 0; i < 5; i++) {
    const angle = (i * 2 * Math.PI) / 5 - Math.PI / 2;
    vertices.push({
      x: Math.cos(angle) * 0.96,
      y: Math.sin(angle) * 0.96,
      z: 0,
      w: 0.65,
    });
  }
  // 5..9: Inner counter-rotated pentagon at w = -0.65
  for (let i = 0; i < 5; i++) {
    const angle = (i * 2 * Math.PI) / 5 - Math.PI / 2 + Math.PI / 5;
    vertices.push({
      x: Math.cos(angle) * 0.6,
      y: Math.sin(angle) * 0.6,
      z: 0,
      w: -0.65,
    });
  }
  // 10..11: 4D Z-poles
  vertices.push({ x: 0, y: 0, z: 0.85, w: 0 });
  vertices.push({ x: 0, y: 0, z: -0.85, w: 0 });

  // 12..16: Outer pentagon ring at w = -0.25 (sized to fit inside viewport)
  for (let i = 0; i < 5; i++) {
    const angle = (i * 2 * Math.PI) / 5 - Math.PI / 2;
    vertices.push({
      x: Math.cos(angle) * 1.22,
      y: Math.sin(angle) * 1.22,
      z: 0,
      w: -0.25,
    });
  }

  const edges: [number, number, EdgeKind][] = [];

  for (let i = 0; i < 5; i++) {
    edges.push([i, (i + 1) % 5, "outer"]);
    edges.push([i, (i + 2) % 5, "star"]);
    edges.push([5 + i, 5 + ((i + 1) % 5), "inner"]);
    edges.push([i, 5 + i, "strut"]);
    edges.push([i, 5 + ((i + 4) % 5), "strut"]);
    edges.push([10, i, "apex"]);
    edges.push([11, 5 + i, "apex"]);
    edges.push([12 + i, 12 + ((i + 1) % 5), "outer"]);
    edges.push([12 + i, i, "strut"]);
  }

  return { vertices, edges };
}

export const PENTAGON_4D = createPentagon4DGeometry();

export function computePentagonViewport(
  width: number,
  height: number,
  topBarOffset = 56,
  scale = 1
): { cx: number; cy: number; minDim: number; radius: number } {
  const availH = Math.max(height - topBarOffset, 240);
  const cx = width / 2;
  const cy = topBarOffset + availH / 2;
  const minDim = Math.min(width, availH);
  const radius = minDim * 0.225 * scale;
  return { cx, cy, minDim, radius };
}

export function projectPentagon4D(
  vertices: Vec4[],
  angles: PentagonAngles,
  cx: number,
  cy: number,
  radius: number
): ProjectedVertex[] {
  const cosXW = Math.cos(angles.xw);
  const sinXW = Math.sin(angles.xw);
  const cosYW = Math.cos(angles.yw);
  const sinYW = Math.sin(angles.yw);
  const cosXZ = Math.cos(angles.xz);
  const sinXZ = Math.sin(angles.xz);
  const cosYZ = Math.cos(angles.yz);
  const sinYZ = Math.sin(angles.yz);

  return vertices.map((v) => {
    let x = v.x * cosXW - v.w * sinXW;
    let w = v.x * sinXW + v.w * cosXW;
    let y = v.y;
    let z = v.z;

    const y1 = y * cosYW - w * sinYW;
    const w1 = y * sinYW + w * cosYW;
    y = y1;
    w = w1;

    const x2 = x * cosXZ - z * sinXZ;
    const z2 = x * sinXZ + z * cosXZ;
    x = x2;
    z = z2;

    const y3 = y * cosYZ - z * sinYZ;
    const z3 = y * sinYZ + z * cosYZ;
    y = y3;
    z = z3;

    const d4 = 3.6;
    const factor4 = d4 / (d4 - w);
    const x3d = x * factor4;
    const y3d = y * factor4;
    const z3d = z * factor4;

    const d3 = 4.2;
    const factor3 = d3 / (d3 - z3d);

    return {
      sx: cx + x3d * factor3 * radius,
      sy: cy + y3d * factor3 * radius,
      depth: z3d + w * 0.45,
    };
  });
}
