// Coordinates are in the original 1536 × 864 photograph.
const cx = 945;
const cy = 474;
const radius = 228;
const turn = Math.PI * 2;
const clamp = (value: number) => Math.min(1, Math.max(0, value));
const smooth = (value: number) => {
  const t = clamp(value);
  return t * t * (3 - 2 * t);
};

// The sleeve hides the left half of the pressing. Reflect its printed face
// across the spindle so the waveform stays continuous as it rotates.
function discTexture(image: HTMLImageElement) {
  const disc = document.createElement('canvas');
  disc.width = disc.height = radius * 2;
  const ctx = disc.getContext('2d')!;
  ctx.translate(radius, radius);
  ctx.beginPath();
  ctx.arc(0, 0, radius, 0, turn);
  ctx.clip();
  for (const direction of [1, -1]) {
    ctx.setTransform(direction, 0, 0, 1, radius, radius);
    ctx.drawImage(image, cx, cy - 224, radius, 448, 0, -radius, radius, radius * 2);
  }
  return disc;
}

function drawLight(ctx: CanvasRenderingContext2D, time: number) {
  const intensity = smooth((time - .54) / .53) * (1 - smooth((time - 2.1) / .57));
  if (!intensity) return;
  ctx.save();
  ctx.globalCompositeOperation = 'lighter';
  for (let stream = 0; stream < 3; stream++) {
    const color = ['#45ecff', '#ffc478', '#a58cff'][stream];
    const phase = time * 3 + stream * 2;
    const start = [-1.25, -.4, .48][stream] + .18 * Math.sin(phase);
    const point = (t: number, offset: number) => {
      const angle = start + .85 * t + .12 * Math.sin(6 * t + phase) * t;
      const distance = 218 + 272 * t * t + 25 * t * Math.sin(t * 10 - phase) + offset;
      return [cx + distance * Math.cos(angle), cy + distance * Math.sin(angle)];
    };
    const glow = ctx.createRadialGradient(cx, cy, 209, cx, cy, 460);
    glow.addColorStop(0, color);
    glow.addColorStop(.5, color + 'aa');
    glow.addColorStop(1, color + '00');
    ctx.strokeStyle = glow;
    ctx.fillStyle = ctx.shadowColor = color;
    ctx.shadowBlur = 0;
    for (let strand = 0; strand < 6; strand++) {
      ctx.beginPath();
      for (let sample = 0; sample <= 64; sample++) {
        const t = sample / 64;
        const [x, y] = point(t, strand * 3 * Math.sin(11 * t - phase + strand * .4));
        ctx.lineTo(x, y);
      }
      ctx.globalAlpha = intensity * (strand === 0 ? .12 : .34);
      ctx.lineWidth = strand === 0 ? 11 : 1;
      ctx.shadowBlur = strand === 0 ? 12 : 0;
      ctx.stroke();
    }
    ctx.shadowBlur = 0;
    for (let index = 0; index < 100; index++) {
      const t = (time * .68 + index * .618034) % 1;
      const [x, y] = point(t, (8 + 65 * t) * Math.sin(index * 31.7));
      const size = .6 + 1.5 * Math.pow(Math.cos(index + time * 5), 6);
      ctx.globalAlpha = intensity * Math.sin(t * Math.PI);
      ctx.beginPath();
      ctx.arc(x, y, size, 0, turn);
      ctx.fill();
      if (index % 9 === 0) {
        ctx.fillRect(x - size * 3, y, size * 6, .8);
        ctx.fillRect(x, y - size * 3, .8, size * 6);
      }
    }
  }
  ctx.restore();
}

// Tile adjacent wood grain under the moving disc and feather the outer edge.
function deskTexture(image: HTMLImageElement) {
  const patch = document.createElement('canvas');
  patch.width = 320;
  patch.height = 540;
  const ctx = patch.getContext('2d')!;
  for (let x = 0; x < patch.width; x += 80) {
    ctx.drawImage(image, 1180, 204, 40, 540, x, 0, 40, 540);
    ctx.save();
    ctx.translate(x + 80, 0);
    ctx.scale(-1, 1);
    ctx.drawImage(image, 1180, 204, 40, 540, 0, 0, 40, 540);
    ctx.restore();
  }
  const shadow = ctx.createLinearGradient(47, 0, 280, 0);
  shadow.addColorStop(0, '#05061866');
  shadow.addColorStop(1, '#05061800');
  ctx.fillStyle = shadow;
  ctx.fillRect(0, 0, 320, 540);
  ctx.globalCompositeOperation = 'destination-in';
  const feather = ctx.createRadialGradient(49, 270, 232, 49, 270, 268);
  feather.addColorStop(0, 'black');
  feather.addColorStop(1, 'transparent');
  ctx.fillStyle = feather;
  ctx.fillRect(0, 0, 320, 540);
  return patch;
}

export function animateDisc(image: HTMLImageElement, canvas: HTMLCanvasElement) {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const disc = discTexture(image);
  const desk = deskTexture(image);
  const sleeveEdge = new Path2D('M942 0 L943 423 C893 445 895 506 943 523 L944 864 H1536 V0 Z');
  const started = performance.now();
  let frame: number;
  const paint = (now: number) => {
    const time = (now - started) / 1000;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (time >= 2.68) return;
    const slide = smooth(time / .86);
    const spin = smooth((time - .64) / 1.94);
    ctx.save();
    ctx.translate(-896, 0);
    ctx.clip(sleeveEdge);
    ctx.drawImage(desk, 896, 204);
    ctx.save();
    ctx.translate(cx - (1 - slide) * 228, cy);
    ctx.scale(1, 224 / radius);
    ctx.rotate(turn * spin);
    ctx.shadowColor = '#000b';
    ctx.shadowBlur = 0;
    ctx.shadowOffsetY = 5;
    ctx.drawImage(disc, -radius, -radius);
    ctx.restore();
    drawLight(ctx, time);
    ctx.restore();
    frame = requestAnimationFrame(paint);
  };
  paint(started);
  return () => cancelAnimationFrame(frame);
}
