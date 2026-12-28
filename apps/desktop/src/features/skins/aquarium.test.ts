import { describe, expect, test } from "vitest";
import { steer } from "./aquarium";
import { projectBody } from "./reef-fish";
import { turtleStroke } from "./reef-turtle";

function fish(x: number) {
  return {
    x,
    y: 300,
    vx: 0,
    vy: 0,
    heading: 1,
    tailHeading: 1,
    size: 1,
    pace: 1,
    phase: 0,
  };
}

describe("aquarium steering", () => {
  test("a passing pointer repels a fish and a resting pointer attracts it from a distance", () => {
    const visitor = fish(400);
    steer(visitor, [], 1 / 30, 0, 0, { x: 500, y: 300, still: false });
    expect(visitor.vx).toBeLessThan(0);
    for (let i = 0; i < 30; i++)
      steer(visitor, [], 1 / 30, 0, 0, { x: 500, y: 300, still: true });
    expect(visitor.x).toBeGreaterThan(400);
    expect(visitor.x).toBeLessThan(500);
  });
  test("fish separate and turn gradually, and a zero-length frame preserves their state", () => {
    const visitor = fish(400);
    const school = [visitor, fish(445)];
    steer(visitor, school, 1 / 30, 0, 0, null);
    expect(visitor.vx).toBeLessThan(0);
    expect(visitor.heading).toBeGreaterThan(0);
    for (let i = 0; i < 30; i++) steer(visitor, school, 1 / 30, -70, 0, null);
    expect(visitor.heading).toBe(-1);
    const paused = { ...visitor };
    steer(visitor, school, 0, 70, 0, null);
    expect(visitor).toEqual(paused);
  });
});

describe("reef animal poses", () => {
  test("the head leads a turn and the tail follows through", () => {
    const visitor = fish(400);
    for (let i = 0; i < 14; i++) steer(visitor, [], 1 / 30, -80, 0, null);
    expect(visitor.heading).toBeLessThan(0);
    expect(visitor.tailHeading).toBeGreaterThan(0);
    for (let i = 0; i < 45; i++) steer(visitor, [], 1 / 30, -80, 0, null);
    expect(visitor.tailHeading).toBeCloseTo(-1, 2);
  });
  test.each([true, false])(
    "fish keep their thickness through a full turn (banner %s)",
    (banner) => {
      const front = projectBody(banner, 0).rows;
      for (const row of front) {
        expect(row.cx).toBeCloseTo(0);
        expect(row.extent).toBeCloseTo(row.thickness);
      }
      expect(Math.max(...front.map((r) => r.extent))).toBeGreaterThanOrEqual(
        10,
      );
      for (let step = 1; step <= 20; step++) {
        const right = projectBody(banner, step / 20).rows;
        const left = projectBody(banner, -step / 20).rows;
        for (const [i, row] of right.entries()) {
          expect(row.cx).toBeCloseTo(-left[i].cx);
          expect(row.extent).toBeCloseTo(left[i].extent);
          expect(row.extent).toBeGreaterThanOrEqual(row.thickness);
        }
      }
    },
  );
  test("turtle pushes, coasts, then recovers without another impulse", () => {
    const at = (cycle: number) => turtleStroke(cycle * 2 * Math.PI);
    expect(at(0.16).thrust).toBeCloseTo(1);
    expect(at(0.4)).toEqual({ sweep: 1, thrust: 0 });
    expect(at(0.8).sweep).toBeLessThan(0.5);
    expect(at(0.8).thrust).toBe(0);
    expect(at(1)).toEqual(at(0));
  });
});
