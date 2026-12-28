import { describe, expect, test } from "vitest";
import { steer } from "./aquarium";

function fish(x: number) {
  return { x, y: 300, vx: 0, vy: 0, heading: 1, size: 1, pace: 1, phase: 0 };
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
