// Utilidades de arquivo: baixar, zipar, ler intervalos de páginas e converter imagens.

import { zipSync } from 'fflate';

export function download(data: Uint8Array | Blob, name: string, type = 'application/pdf'): void {
  const blob = data instanceof Blob ? data : new Blob([data as BlobPart], { type });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 30_000);
}

/** Junta vários arquivos num .zip (sem recomprimir PDFs e imagens, que já vêm comprimidos). */
export function zip(files: { name: string; data: Uint8Array }[]): Uint8Array {
  const entries: Record<string, [Uint8Array, { level: 0 }]> = {};
  for (const f of files) entries[f.name] = [f.data, { level: 0 }];
  return zipSync(entries);
}

/**
 * Lê intervalos como "1-3, 5, 8-" (páginas começando em 1) e devolve os índices (0..total-1) na ordem escrita.
 * Vazio = todas. Devolve null se algo não fizer sentido.
 */
export function parseRanges(text: string, total: number): number[] | null {
  const t = text.trim();
  if (!t) return Array.from({ length: total }, (_, i) => i);
  const out: number[] = [];
  for (const part of t.split(/[,;\s]+/).filter(Boolean)) {
    const m = /^(\d*)\s*-\s*(\d*)$/.exec(part) ?? /^(\d+)$/.exec(part);
    if (!m) return null;
    const a = m[1] ? Number(m[1]) : 1;
    const b = m.length > 2 ? (m[2] ? Number(m[2]) : total) : a;
    if (a < 1 || b > total || a > b) return null;
    for (let i = a; i <= b; i++) out.push(i - 1);
  }
  return out.length ? out : null;
}

export async function canvasBytes(canvas: HTMLCanvasElement, type: 'image/png' | 'image/jpeg', quality = 0.9): Promise<Uint8Array> {
  const blob = await new Promise<Blob | null>((res) => canvas.toBlob(res, type, quality));
  if (!blob) throw new Error('Não consegui gerar a imagem.');
  return new Uint8Array(await blob.arrayBuffer());
}

export function readAsDataUrl(file: Blob): Promise<string> {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(r.result as string);
    r.onerror = () => rej(r.error);
    r.readAsDataURL(file);
  });
}

export const isPdf = (f: File) => f.type === 'application/pdf' || /\.pdf$/i.test(f.name);
export const isImage = (f: File) => /^image\/(png|jpeg|webp|gif|bmp)$/.test(f.type) || /\.(png|jpe?g|webp|gif|bmp)$/i.test(f.name);
