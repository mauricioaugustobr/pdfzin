import { cssFamily, realFont } from './fonts';
import type { Annot, FontSpec, ShapeAnnot, TextAnnot } from './types';

export const FONT_STACK = 'Helvetica, Arial, "Liberation Sans", sans-serif';
export const LINE_HEIGHT = 1.2;

const FAMILIES: Record<FontSpec['family'], string> = {
  sans: FONT_STACK,
  serif: '"Times New Roman", Times, "Liberation Serif", serif',
  mono: '"Courier New", Courier, "Liberation Mono", monospace',
};

/** Família CSS equivalente à fonte padrão que vai para o PDF. */
export function fontFamily(f?: FontSpec): string {
  if (f?.name && realFont(f.name)) return `"${cssFamily(f.name)}", ${FAMILIES[f.family]}`;
  return FAMILIES[f?.family ?? 'sans'];
}

/** Valor do `font` do canvas/CSS para um tamanho em px. */
export function cssFont(f: FontSpec | undefined, size: number): string {
  return `${f?.italic ? 'italic ' : ''}${f?.bold ? 'bold ' : ''}${size}px ${fontFamily(f)}`;
}

export interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

const measureCtx = document.createElement('canvas').getContext('2d')!;

export function textLines(a: TextAnnot): string[] {
  return a.text.split('\n');
}

export function textWidth(line: string, size: number, font?: FontSpec): number {
  measureCtx.font = cssFont(font, size);
  return measureCtx.measureText(line).width;
}

/** Caixa no sistema local da edição (origem em x,y; já girado quando houver `rot`). */
export function localBox(a: Annot): Box {
  switch (a.kind) {
    case 'text': {
      const lines = textLines(a);
      const w = Math.max(4, ...lines.map((l) => textWidth(l, a.size, a.font)));
      const lh = a.size * LINE_HEIGHT;
      return { x0: -2, y0: -(lines.length - 1) * lh - a.size * 0.3, x1: w + 2, y1: a.size };
    }
    case 'image':
      return { x0: 0, y0: 0, x1: a.w, y1: a.h };
    case 'rect':
      return { x0: 0, y0: 0, x1: a.w, y1: a.h };
    case 'shape': {
      const p = a.width / 2 + 2;
      return { x0: Math.min(a.x1, a.x2) - p, y0: Math.min(a.y1, a.y2) - p, x1: Math.max(a.x1, a.x2) + p, y1: Math.max(a.y1, a.y2) + p };
    }
    case 'note':
      return { x0: 0, y0: -NOTE_SIZE, x1: NOTE_SIZE, y1: 0 };
    case 'ink': {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (let i = 0; i < a.points.length; i += 2) {
        x0 = Math.min(x0, a.points[i]);
        x1 = Math.max(x1, a.points[i]);
        y0 = Math.min(y0, a.points[i + 1]);
        y1 = Math.max(y1, a.points[i + 1]);
      }
      const p = a.width / 2 + 2;
      return { x0: x0 - p, y0: y0 - p, x1: x1 + p, y1: y1 + p };
    }
  }
}

/** Lado do ícone da nota adesiva, em pontos. */
export const NOTE_SIZE = 18;

export function origin(a: Annot): { x: number; y: number; rot: number } {
  if (a.kind === 'ink' || a.kind === 'shape') return { x: 0, y: 0, rot: 0 };
  if (a.kind === 'rect' || a.kind === 'note') return { x: a.x, y: a.y, rot: 0 };
  return { x: a.x, y: a.y, rot: a.rot };
}

/** Converte um ponto do PDF para o sistema local da edição. */
export function toLocal(a: Annot, px: number, py: number): [number, number] {
  const o = origin(a);
  const r = (-o.rot * Math.PI) / 180;
  const dx = px - o.x, dy = py - o.y;
  return [dx * Math.cos(r) - dy * Math.sin(r), dx * Math.sin(r) + dy * Math.cos(r)];
}

/** Converte um ponto local da edição para o PDF. */
export function fromLocal(a: Annot, lx: number, ly: number): [number, number] {
  const o = origin(a);
  const r = (o.rot * Math.PI) / 180;
  return [o.x + lx * Math.cos(r) - ly * Math.sin(r), o.y + lx * Math.sin(r) + ly * Math.cos(r)];
}

export function hitTest(a: Annot, px: number, py: number, tolerance: number): boolean {
  const [lx, ly] = toLocal(a, px, py);
  const b = localBox(a);
  if (lx < b.x0 - tolerance || lx > b.x1 + tolerance || ly < b.y0 - tolerance || ly > b.y1 + tolerance) return false;
  if (a.kind === 'shape' && (a.shape === 'line' || a.shape === 'arrow')) {
    return distToSegment(px, py, a.x1, a.y1, a.x2, a.y2) <= a.width / 2 + tolerance + 2;
  }
  if (a.kind !== 'ink') return true;
  // Desenho: perto de algum segmento do traço.
  const lim = a.width / 2 + tolerance;
  for (let i = 0; i + 3 < a.points.length; i += 2) {
    if (distToSegment(px, py, a.points[i], a.points[i + 1], a.points[i + 2], a.points[i + 3]) <= lim) return true;
  }
  return a.points.length === 2 && Math.hypot(px - a.points[0], py - a.points[1]) <= lim;
}

function distToSegment(px: number, py: number, x1: number, y1: number, x2: number, y2: number): number {
  const dx = x2 - x1, dy = y2 - y1;
  const len = dx * dx + dy * dy;
  const t = len ? Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / len)) : 0;
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

/** Alça de redimensionar: canto de baixo à direita (local) para imagens e retângulos; a ponta final nas formas. */
export function resizeHandle(a: Annot): [number, number] | null {
  if (a.kind === 'shape') return [a.x2, a.y2];
  if (a.kind !== 'image' && a.kind !== 'rect') return null;
  return fromLocal(a, a.w, 0);
}

export function moveAnnot(a: Annot, dx: number, dy: number): void {
  if (a.kind === 'ink') {
    for (let i = 0; i < a.points.length; i += 2) {
      a.points[i] += dx;
      a.points[i + 1] += dy;
    }
  } else if (a.kind === 'shape') {
    a.x1 += dx;
    a.x2 += dx;
    a.y1 += dy;
    a.y2 += dy;
  } else {
    a.x += dx;
    a.y += dy;
  }
}

export function hexToRgb(hex: string): [number, number, number] {
  const n = parseInt(hex.replace('#', ''), 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

export function uid(): string {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
}

/** Traços (polilinhas) de uma forma, em pontos do PDF. A elipse é desenhada à parte. */
export function shapeStrokes(a: ShapeAnnot): number[][] {
  const { x1, y1, x2, y2 } = a;
  const bx0 = Math.min(x1, x2), by0 = Math.min(y1, y2), bw = Math.abs(x2 - x1), bh = Math.abs(y2 - y1);
  const at = (u: number, v: number) => [bx0 + u * bw, by0 + v * bh];
  switch (a.shape) {
    case 'line':
      return [[x1, y1, x2, y2]];
    case 'arrow': {
      const ang = Math.atan2(y2 - y1, x2 - x1);
      const len = Math.min(Math.hypot(x2 - x1, y2 - y1) * 0.5, Math.max(9, a.width * 4));
      const wing = (d: number) => [x2 - len * Math.cos(ang + d), y2 - len * Math.sin(ang + d)];
      return [[x1, y1, x2, y2], [...wing(0.45), x2, y2, ...wing(-0.45)]];
    }
    case 'check':
      return [[...at(0.05, 0.5), ...at(0.38, 0.1), ...at(0.95, 0.92)]];
    case 'cross':
      return [[...at(0.08, 0.08), ...at(0.92, 0.92)], [...at(0.08, 0.92), ...at(0.92, 0.08)]];
    default:
      return [];
  }
}
