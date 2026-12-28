const { sin, cos, abs } = Math;

/** Sample the changing slope of crossing waves, compressed toward the horizon. */
export function reefSurface(token: (name: string) => string) {
  const tile = document.createElement("canvas");
  tile.width = 640;
  tile.height = 60;
  const water = tile.getContext("2d")!;
  const pixels = water.createImageData(tile.width, tile.height);
  const tint = (key: string) => Number.parseInt(token(key).slice(1), 16);
  const deep = tint("ocean"),
    blue = tint("cyan"),
    glint = tint("ice");
  const sun = Float32Array.from(
    { length: tile.width },
    (_, x) => 0.64 + 0.32 * cos((x / tile.width - 0.75) * 5.2),
  );
  // Average the specular highlights around the nine shafts of sunlight.
  const shafts = new Float32Array(9);
  return (ctx: CanvasRenderingContext2D, width: number, t: number) => {
    const { data } = pixels;
    shafts.fill(0);
    let i = 0;
    for (let y = 0; y < tile.height; y++) {
      const depth = y / tile.height;
      const v = depth * (8 + 10 * depth);
      const drift = sin(v * 1.6 + t * 0.74);
      const falloff = (1 - depth) ** 1.65;
      for (let x = 0; x < tile.width; x++) {
        const u = (x - 320) * 0.043 * (1 + depth * 0.52);
        const light = sun[x];
        const a = sin(u + v + t * 0.88 + drift);
        const b = cos(1.87 * u - 2.13 * v - t * 1.23 + a * 0.94);
        const slope =
          a +
          0.65 * b +
          0.44 * sin(3.2 * u + 3 * v - t * 1.46 + b) +
          0.18 * cos(6 * u - 4.2 * v + t * 1.71);
        const reflection = Math.max(0, 1 - abs(slope - 0.84) * 3.3);
        if (y < 14) {
          const beam = Math.round((x / tile.width - 0.53) / 0.046);
          if (beam >= 0 && beam < shafts.length) shafts[beam] += reflection;
        }
        const col = reflection > 0.34 ? glint : slope > 0 ? blue : deep;
        data[i++] = col >> 16;
        data[i++] = (col >> 8) & 255;
        data[i++] = col & 255;
        data[i++] =
          falloff *
          (slope > 0
            ? (Math.min(55, slope * 240) + 198 * reflection) * light
            : Math.min(139, -slope * 133));
      }
    }
    water.putImageData(pixels, 0, 0);
    ctx.drawImage(tile, 0, 0, width, 114);
    return shafts;
  };
}
