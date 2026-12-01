import { ensureFontLoaded } from './fonts';
import { LINE_HEIGHT, NOTE_SIZE, cssFont, fromLocal, localBox, resizeHandle, shapeStrokes, textLines } from './geometry';
import type { Annot, Watermark } from './types';

const images = new Map<string, HTMLImageElement>();

/** Imagem decodificada (com cache). Chama `onLoad` quando ainda não estava pronta. */
function getImage(src: string, onLoad: () => void): HTMLImageElement | null {
  let img = images.get(src);
  if (!img) {
    img = new Image();
    img.onload = onLoad;
    img.src = src;
    images.set(src, img);
  }
  return img.complete && img.naturalWidth ? img : null;
}

/**
 * Desenha as edições. O contexto já deve estar com a transformação do viewport do PDF.js
 * (espaço do usuário do PDF → pixels), então tudo aqui é em pontos do PDF, eixo Y para cima.
 */
export function drawAnnots(ctx: CanvasRenderingContext2D, annots: Annot[], onImageLoad: () => void): void {
  for (const a of annots) {
    ctx.save();
    switch (a.kind) {
      case 'rect':
        if (a.mode === 'highlight') {
          ctx.globalCompositeOperation = 'multiply';
          ctx.globalAlpha = 0.45;
          ctx.fillStyle = a.color;
          ctx.fillRect(a.x, a.y, a.w, a.h);
        } else if (a.mode === 'whiteout' || a.mode === 'redact') {
          ctx.fillStyle = a.mode === 'redact' ? '#000000' : a.color;
          ctx.fillRect(a.x, a.y, a.w, a.h);
        } else if (a.mode === 'underline' || a.mode === 'strike') {
          const t = markThickness(a.h);
          ctx.fillStyle = a.color;
          ctx.fillRect(a.x, markY(a), a.w, t);
        } else {
          ctx.strokeStyle = a.color;
          ctx.lineWidth = a.width;
          ctx.strokeRect(a.x, a.y, a.w, a.h);
        }
        break;
      case 'ink':
        ctx.strokeStyle = a.color;
        ctx.lineWidth = a.width;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.beginPath();
        ctx.moveTo(a.points[0], a.points[1]);
        if (a.points.length === 2) ctx.lineTo(a.points[0] + 0.01, a.points[1]);
        for (let i = 2; i < a.points.length; i += 2) ctx.lineTo(a.points[i], a.points[i + 1]);
        ctx.stroke();
        break;
      case 'shape':
        ctx.strokeStyle = a.color;
        ctx.lineWidth = a.width;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.beginPath();
        if (a.shape === 'ellipse') {
          ctx.ellipse((a.x1 + a.x2) / 2, (a.y1 + a.y2) / 2, Math.abs(a.x2 - a.x1) / 2, Math.abs(a.y2 - a.y1) / 2, 0, 0, Math.PI * 2);
        } else {
          for (const s of shapeStrokes(a)) {
            ctx.moveTo(s[0], s[1]);
            for (let i = 2; i < s.length; i += 2) ctx.lineTo(s[i], s[i + 1]);
          }
        }
        ctx.stroke();
        break;
      case 'note':
        drawNoteIcon(ctx, a.x, a.y, a.color);
        break;
      case 'text': {
        ensureFontLoaded(a.font, onImageLoad);
        ctx.translate(a.x, a.y);
        ctx.rotate((a.rot * Math.PI) / 180);
        ctx.scale(1, -1);
        ctx.fillStyle = a.color;
        ctx.font = cssFont(a.font, a.size);
        ctx.textBaseline = 'alphabetic';
        textLines(a).forEach((line, i) => ctx.fillText(line, 0, i * a.size * LINE_HEIGHT));
        break;
      }
      case 'image': {
        const img = getImage(a.src, onImageLoad);
        if (img) {
          ctx.translate(a.x, a.y);
          ctx.rotate((a.rot * Math.PI) / 180);
          ctx.scale(1, -1);
          ctx.drawImage(img, 0, -a.h, a.w, a.h);
        }
        break;
      }
    }
    ctx.restore();
  }
}

/** Espessura e altura da linha de sublinhado/tachado, a partir da altura marcada. */
export const markThickness = (h: number) => Math.max(0.8, h * 0.08);
export const markY = (a: { y: number; h: number; mode: string }) =>
  a.mode === 'underline' ? a.y + a.h * 0.04 : a.y + a.h * 0.42;

/** Ícone da nota adesiva (canto superior esquerdo em x,y). */
function drawNoteIcon(ctx: CanvasRenderingContext2D, x: number, y: number, color: string): void {
  const s = NOTE_SIZE;
  ctx.fillStyle = color;
  ctx.strokeStyle = 'rgb(0 0 0 / 0.45)';
  ctx.lineWidth = 0.8;
  ctx.beginPath();
  ctx.moveTo(x, y);
  ctx.lineTo(x + s, y);
  ctx.lineTo(x + s, y - s * 0.7);
  ctx.lineTo(x + s * 0.7, y - s);
  ctx.lineTo(x, y - s);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
  ctx.strokeStyle = 'rgb(0 0 0 / 0.55)';
  for (let i = 1; i <= 3; i++) {
    ctx.beginPath();
    ctx.moveTo(x + s * 0.2, y - s * 0.22 * i);
    ctx.lineTo(x + s * 0.8, y - s * 0.22 * i);
    ctx.stroke();
  }
}

/** Marca d'água na diagonal, no centro da página. `view` = caixa visível da página; `rotation` = giro da página. */
export function drawWatermark(ctx: CanvasRenderingContext2D, wm: Watermark, view: number[], rotation: number): void {
  const [x0, y0, x1, y1] = view;
  ctx.save();
  ctx.translate((x0 + x1) / 2, (y0 + y1) / 2);
  ctx.rotate(((45 + rotation) * Math.PI) / 180);
  ctx.scale(1, -1);
  ctx.globalAlpha = wm.opacity;
  ctx.fillStyle = wm.color;
  ctx.font = cssFont({ family: 'sans', bold: true, italic: false }, wm.size);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(wm.text, 0, 0);
  ctx.restore();
}

/** Contorno e alça da edição selecionada. `px` = tamanho de 1 pixel de tela em pontos do PDF. */
export function drawSelection(ctx: CanvasRenderingContext2D, a: Annot, px: number): void {
  const b = localBox(a);
  const corners = [
    fromLocal(a, b.x0, b.y0),
    fromLocal(a, b.x1, b.y0),
    fromLocal(a, b.x1, b.y1),
    fromLocal(a, b.x0, b.y1),
  ];
  ctx.save();
  ctx.strokeStyle = '#2f6bff';
  ctx.lineWidth = 1.5 * px;
  ctx.setLineDash([5 * px, 4 * px]);
  ctx.beginPath();
  corners.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
  ctx.closePath();
  ctx.stroke();
  const h = resizeHandle(a);
  if (h) {
    ctx.setLineDash([]);
    ctx.fillStyle = '#ffffff';
    ctx.lineWidth = 2 * px;
    ctx.beginPath();
    ctx.arc(h[0], h[1], 6 * px, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  }
  ctx.restore();
}
