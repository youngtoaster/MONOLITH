// The wide desk embeds the original sleeve composition at (349, 68),
// scaled to 1440 × 810. Keep the animation in sleeve coordinates.
const sourceX = 349;
const sourceY = 68;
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
function discTexture(image: HTMLImageElement, scale: number) {
  const disc = document.createElement('canvas');
  disc.width = disc.height = Math.round(radius * 2 * scale);
  const ctx = disc.getContext('2d')!;
  ctx.scale(scale, scale);
  ctx.translate(radius, radius);
  ctx.beginPath();
  ctx.arc(0, 0, radius, 0, turn);
  ctx.clip();
  for (const direction of [1, -1]) {
    ctx.setTransform(direction * scale, 0, 0, scale, radius * scale, radius * scale);
    ctx.drawImage(image, sourceX + cx * scale, sourceY + (cy - 224) * scale, radius * scale, 448 * scale, 0, -radius, radius, radius * 2);
  }
  return disc;
}

// Tile adjacent wood grain under the moving disc and feather the outer edge.
function deskTexture(image: HTMLImageElement, scale: number) {
  const patch = document.createElement('canvas');
  patch.width = 320;
  patch.height = 540;
  const ctx = patch.getContext('2d')!;
  for (let x = 0; x < patch.width; x += 80) {
    ctx.drawImage(image, sourceX + 1180 * scale, sourceY + 204 * scale, 40 * scale, 540 * scale, x, 0, 40, 540);
    ctx.save();
    ctx.translate(x + 80, 0);
    ctx.scale(-1, 1);
    ctx.drawImage(image, sourceX + 1180 * scale, sourceY + 204 * scale, 40 * scale, 540 * scale, 0, 0, 40, 540);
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

// Integrate a smooth acceleration curve so the rotation reaches a steady
// speed without a velocity jump when the disc finishes sliding out.
function rotation(time: number) {
  const elapsed = Math.max(0, time - .58);
  const ramp = .55;
  const t = clamp(elapsed / ramp);
  const acceleration = ramp * t ** 3 * (1 - t / 2);
  return (acceleration + Math.max(0, elapsed - ramp)) * turn / 2.4;
}

export function animateDisc(image: HTMLImageElement, canvas: HTMLCanvasElement) {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const scale = 1440 / 1536;
  const disc = discTexture(image, scale);
  const desk = deskTexture(image, scale);
  const resize = () => {
    const ratio = Math.min(2, Math.max(1, canvas.clientWidth * window.devicePixelRatio / 640));
    if (canvas.width === Math.round(640 * ratio) && canvas.height === Math.round(864 * ratio)) return;
    canvas.width = Math.round(640 * ratio);
    canvas.height = Math.round(864 * ratio);
    ctx.setTransform(canvas.width / 640, 0, 0, canvas.height / 864, 0, 0);
  };
  resize();
  const observer = new ResizeObserver(resize);
  observer.observe(canvas);
  const sleeveEdge = new Path2D('M942 0 L943 423 C893 445 895 506 943 523 L944 864 H1536 V0 Z');
  const face = new Path2D();
  face.arc(0, 0, radius - 6, 0, turn);
  face.moveTo(80, 0);
  face.arc(0, 0, 80, 0, turn);

  const started = performance.now();
  let frame: number;
  const paint = (now: number) => {
    const time = (now - started) / 1000;
    const slide = smooth(time / .9);
    const x = cx - (1 - slide) * radius;
    ctx.clearRect(0, 204, 320, 540);
    ctx.save();
    ctx.translate(-896, 0);
    ctx.clip(sleeveEdge);
    if (slide < 1) {
      ctx.save();
      // Blend back to the photograph as the rim reaches its resting position.
      ctx.globalAlpha = 1 - smooth((slide - .98) / .02);
      ctx.drawImage(desk, 896, 204);
      ctx.shadowColor = '#0008';
      ctx.shadowBlur = 8;
      ctx.shadowOffsetY = 5;
      ctx.drawImage(disc, x - radius, cy - 224, radius * 2, 448);
      ctx.restore();
    }
    // Keep the spindle, rim and sleeve stationary while the printed face turns.
    ctx.translate(x, cy);
    ctx.scale(1, 224 / radius);
    ctx.clip(face, 'evenodd');
    ctx.rotate(rotation(time));
    ctx.drawImage(disc, -radius, -radius, radius * 2, radius * 2);
    ctx.restore();
    frame = requestAnimationFrame(paint);
  };
  paint(started);
  return () => { observer.disconnect(); cancelAnimationFrame(frame); };
}
