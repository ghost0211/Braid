import { describe, expect, it } from "vitest";
import {
  canvasPixels,
  PIVOT,
  PLATE,
  placeWindmill,
  SAIL_REST_DEG,
  sailAngle,
  sailKeyframes,
} from "./windmill";

const degrees = (frame: Keyframe) =>
  Number(/rotate\(([-\d.]+)deg\)/.exec(String(frame.transform))?.[1]);

describe("windmill sails", () => {
  it("turns a quarter turn per loop so four identical sails repeat seamlessly", () => {
    expect(sailAngle(0)).toBe(SAIL_REST_DEG);
    expect(sailAngle(1)).toBeCloseTo(SAIL_REST_DEG + 90, 9);
    const frames = sailKeyframes();
    expect(frames[0].offset).toBe(0);
    expect(frames.at(-1)?.offset).toBe(1);
    expect(degrees(frames.at(-1) as Keyframe) - degrees(frames[0])).toBeCloseTo(
      90,
      3,
    );
  });

  it("keeps turning forward through the gust", () => {
    const angles = sailKeyframes(96).map(degrees);
    const steps = angles.slice(1).map((angle, i) => angle - angles[i]);
    expect(Math.min(...steps)).toBeGreaterThan(0);
    // The gust varies speed by about 8 %, so the motion stays gentle.
    expect(Math.max(...steps) / Math.min(...steps)).toBeLessThan(1.2);
  });

  it("anchors the rotor to the pivot of the cover-fitted wallpaper", () => {
    const stage = { left: -160, top: 0, width: 1600, height: 900.5 };
    const place = placeWindmill(stage);
    const cx = place.rotor.left + place.rotor.size / 2;
    const cy = place.rotor.top + place.rotor.size / 2;
    expect(cx).toBeCloseTo(
      stage.left + (PIVOT.x / PLATE.width) * stage.width,
      6,
    );
    expect(cy).toBeCloseTo(
      stage.top + (PIVOT.y / PLATE.height) * stage.height,
      6,
    );
    expect(place.hub.left + place.hub.size / 2).toBeCloseTo(cx, 6);
    expect(place.scale).toBeCloseTo(1600 / 1672, 9);
    // The shadow falls down and to the right of the sails.
    expect(place.shadow.left + place.shadow.size / 2).toBeGreaterThan(cx);
    expect(place.shadow.top + place.shadow.size / 2).toBeGreaterThan(cy);
    expect(place.towerClip).toMatch(/^polygon\((-?[\d.]+px -?[\d.]+px, ){6}/);
  });

  it("caps the canvas backing store", () => {
    expect(canvasPixels(670, 2)).toBe(1340);
    expect(canvasPixels(2400, 2)).toBe(2048);
    expect(canvasPixels(0, 1)).toBe(1);
  });
});
