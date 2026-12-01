// Fontes reais (Google Fonts, licença OFL/Apache), servidas de public/fonts e embutidas no PDF só
// com os caracteres usados. Na tela, entram via FontFace com o mesmo nome; o PDF final usa os mesmos arquivos.

import type { FontSpec } from './types';

export interface RealFont {
  /** Nome do arquivo em public/fonts (sem o estilo). */
  key: string;
  label: string;
  family: FontSpec['family'];
  /** A Dancing Script não tem itálico. */
  italic: boolean;
}

export const REAL_FONTS: RealFont[] = [
  { key: 'roboto', label: 'Roboto', family: 'sans', italic: true },
  { key: 'open-sans', label: 'Open Sans', family: 'sans', italic: true },
  { key: 'lato', label: 'Lato', family: 'sans', italic: true },
  { key: 'montserrat', label: 'Montserrat', family: 'sans', italic: true },
  { key: 'poppins', label: 'Poppins', family: 'sans', italic: true },
  { key: 'merriweather', label: 'Merriweather', family: 'serif', italic: true },
  { key: 'lora', label: 'Lora', family: 'serif', italic: true },
  { key: 'playfair-display', label: 'Playfair Display', family: 'serif', italic: true },
  { key: 'roboto-mono', label: 'Roboto Mono', family: 'mono', italic: true },
  { key: 'dancing-script', label: 'Dancing Script (manuscrita)', family: 'sans', italic: false },
];

export const realFont = (key?: string) => REAL_FONTS.find((f) => f.key === key);

/** Nome CSS da família carregada via FontFace. */
export const cssFamily = (key: string) => `pdfzin-${key}`;

function fileOf(spec: FontSpec): string {
  const f = realFont(spec.name)!;
  return `${f.key}-${spec.bold ? 700 : 400}-${spec.italic && f.italic ? 'italic' : 'normal'}.ttf`;
}

const fontsUrl = () => new URL('./fonts/', document.baseURI).href;

const requested = new Set<string>();
const ready = new Set<string>();

/** Carrega a variação da fonte para a tela. Chama `onReady` quando ela chega (para redesenhar). */
export function ensureFontLoaded(spec: FontSpec | undefined, onReady: () => void): boolean {
  if (!spec?.name || !realFont(spec.name)) return true;
  const file = fileOf(spec);
  if (ready.has(file)) return true;
  if (!requested.has(file)) {
    requested.add(file);
    const f = realFont(spec.name)!;
    const face = new FontFace(cssFamily(f.key), `url(${fontsUrl()}${file})`, {
      weight: spec.bold ? '700' : '400',
      style: spec.italic && f.italic ? 'italic' : 'normal',
    });
    face.load().then(
      (loaded) => {
        document.fonts.add(loaded);
        ready.add(file);
        onReady();
      },
      (err) => console.warn('Fonte não carregou', file, err)
    );
  }
  return false;
}

/** Bytes do TTF da variação, para o PDF. */
export async function fontBytes(spec: FontSpec): Promise<Uint8Array> {
  const res = await fetch(fontsUrl() + fileOf(spec));
  if (!res.ok) throw new Error(`Fonte ${fileOf(spec)} indisponível`);
  return new Uint8Array(await res.arrayBuffer());
}
