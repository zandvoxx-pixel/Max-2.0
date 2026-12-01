import test from "node:test";
import assert from "node:assert/strict";
import {
  PENTAGON_4D,
  computePentagonViewport,
  projectPentagon4D,
} from "./pentagon4d";

test("pentagon 4D geometry creates 17 vertices and 45 point-to-point edges", () => {
  assert.equal(PENTAGON_4D.vertices.length, 17);
  assert.equal(PENTAGON_4D.edges.length, 45);
  for (const [a, b] of PENTAGON_4D.edges) {
    assert.ok(a >= 0 && a < PENTAGON_4D.vertices.length);
    assert.ok(b >= 0 && b < PENTAGON_4D.vertices.length);
    assert.notEqual(a, b);
  }
});

test("projected 4D pentagon stays completely inside desktop and mobile viewports across rotations", () => {
  const viewports = [
    { width: 1440, height: 900 },
    { width: 390, height: 844 },
    { width: 800, height: 600 },
  ];

  for (const vp of viewports) {
    const { cx, cy, radius } = computePentagonViewport(
      vp.width,
      vp.height,
      56,
      1.28
    );

    for (let step = 0; step < 300; step++) {
      const t = step * 0.13;
      const pts = projectPentagon4D(
        PENTAGON_4D.vertices,
        { xw: t, yw: t * 0.71, xz: t * 0.83, yz: t * 0.47 },
        cx,
        cy,
        radius
      );

      for (const p of pts) {
        assert.ok(
          p.sx > 8 && p.sx < vp.width - 8,
          `X out of bounds (${p.sx}) on ${vp.width}x${vp.height}`
        );
        assert.ok(
          p.sy > 56 && p.sy < vp.height - 8,
          `Y out of bounds (${p.sy}) on ${vp.width}x${vp.height}`
        );
      }
    }
  }
});
