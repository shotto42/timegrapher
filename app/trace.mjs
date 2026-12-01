import { TRACE_SECONDS } from './analyzer.mjs';

const HALF_SPAN_MS = 2.5;

function timeLabel(seconds) {
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

export function drawTrace(canvas, points, elapsed, reading) {
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (!width || !height) return;
  const pixelRatio = Math.min(globalThis.devicePixelRatio || 1, 2);
  const pixelsWide = Math.round(width * pixelRatio);
  const pixelsHigh = Math.round(height * pixelRatio);
  if (canvas.width !== pixelsWide || canvas.height !== pixelsHigh) {
    canvas.width = pixelsWide;
    canvas.height = pixelsHigh;
  }
  const context = canvas.getContext('2d');
  context.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
  context.clearRect(0, 0, width, height);

  const left = 16;
  const right = width - 16;
  const top = 16;
  const bottom = height - 31;
  const start = Math.max(0, elapsed - TRACE_SECONDS);
  const axisStep = width >= 450 ? 4 : 6;
  // Pan toward the middle of the trace, leaving room for the newest beats.
  const drift = (reading?.rate ?? 0) * TRACE_SECONDS / 86.4;
  const maxCenter = HALF_SPAN_MS - 0.75;
  const center = Math.max(-maxCenter, Math.min(maxCenter, -drift / 2));
  const x = time => left + (time - start) / TRACE_SECONDS * (right - left);
  const y = phase => top + (1 - (phase - center) / HALF_SPAN_MS) * (bottom - top) / 2;
  context.font = '11px Consolas, monospace';
  context.fillStyle = '#a6afa3';
  context.lineWidth = 1;
  context.strokeStyle = '#273128';

  for (let time = Math.ceil(start / axisStep) * axisStep; time <= start + TRACE_SECONDS; time += axisStep) {
    const position = Math.round(x(time)) + 0.5;
    context.beginPath();
    context.moveTo(position, top);
    context.lineTo(position, bottom);
    context.stroke();
    context.textAlign = position > right - 10 ? 'right' : 'center';
    context.fillText(timeLabel(time), position, bottom + 18);
  }

  const colors = ['#e8c880', '#92c4ce', '#7b897e'];
  context.save();
  context.beginPath();
  context.rect(left, top, right - left, bottom - top);
  context.clip();
  for (const kind of [2, 0, 1]) {
    context.fillStyle = colors[kind];
    context.globalAlpha = kind === 2 ? 0.65 : 0.94;
    for (const point of points) {
      if (point.kind !== kind) continue;
      const positionX = x(point.time);
      const positionY = y(point.phase);
      context.beginPath();
      context.arc(positionX, positionY, kind === 2 ? 1.45 : 1.9, 0, 2 * Math.PI);
      context.fill();
    }
  }
  context.restore();
}
