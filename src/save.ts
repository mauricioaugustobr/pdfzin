import {
  BlendMode,
  LineCapStyle,
  LineJoinStyle,
  PDFArray,
  PDFCheckBox,
  PDFDict,
  PDFDocument,
  PDFDropdown,
  PDFFont,
  PDFHexString,
  PDFImage,
  PDFName,
  PDFNumber,
  PDFOptionList,
  PDFPage,
  PDFRadioGroup,
  PDFRawStream,
  PDFTextField,
  StandardFonts,
  closePath,
  degrees,
  fill,
  lineTo,
  moveTo,
  popGraphicsState,
  pushGraphicsState,
  rgb,
  setFillingRgbColor,
  setLineCap,
  setLineJoin,
  setLineWidth,
  setStrokingRgbColor,
  stroke,
} from '@cantoo/pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import { fontBytes, realFont } from './fonts';
import { LINE_HEIGHT, NOTE_SIZE, fromLocal, hexToRgb, shapeStrokes, textLines } from './geometry';
import type { TextLine } from './textedit';
import type { Annot, DocState, FontSpec, FormValue, PageRef, Watermark } from './types';

export class EncryptedPdfError extends Error {}

export interface SourceInput {
  bytes: Uint8Array;
  /** Senha usada para abrir o PDF (quando ele é protegido). */
  password?: string;
}

/** Página que vai como imagem (tarja de verdade ou compressão máxima). `box` = MediaBox da página original. */
export interface RasterPage {
  bytes: Uint8Array;
  jpeg: boolean;
  box: [number, number, number, number];
  /** Giro próprio da página no PDF original. */
  baseRot: number;
}

export interface BuildOptions {
  title?: string;
  raster?: Map<string, RasterPage>;
  /** Texto reconhecido por OCR, gravado invisível (para busca e seleção). */
  ocr?: (ref: PageRef) => TextLine[] | undefined;
  /** Selo discreto "Editado com PDFZIN" no rodapé. */
  badge?: boolean;
  /** Recomprime as fotos do PDF em JPEG menor. */
  compressImages?: boolean;
  /** Protege o PDF final com senha (AES-256). */
  password?: string;
}

type FontGetter = (spec?: FontSpec) => Promise<PDFFont>;

/** Monta o PDF final: páginas na ordem/giro atuais + edições gravadas no conteúdo da página. */
export async function buildPdf(sources: SourceInput[], state: DocState, opts: BuildOptions = {}): Promise<Uint8Array> {
  const used = new Set(state.pages.filter((p) => !opts.raster?.has(p.id)).map((p) => p.src));
  const srcDocs = await Promise.all(
    // Senha vazia abre os PDFs que só têm senha de dono (os que abrem sem pedir senha, mas vêm criptografados).
    sources.map((s, i) =>
      used.has(i) ? PDFDocument.load(s.bytes, { password: s.password ?? '', ignoreEncryption: true, updateMetadata: false }) : null
    )
  );

  fillForms(srcDocs, state.forms ?? {});

  const out = await PDFDocument.create();
  out.registerFontkit(fontkit);
  out.setProducer('PDFZIN (https://github.com/mauricioaugustobr/pdfzin)');
  out.setCreator('PDFZIN');
  if (opts.title) out.setTitle(opts.title);

  // Copia por PDF de origem de uma vez (recursos como fontes não se repetem à toa).
  const copied = new Map<string, PDFPage>();
  for (let s = 0; s < srcDocs.length; s++) {
    const doc = srcDocs[s];
    if (!doc) continue;
    const refs = state.pages.filter((p) => p.src === s && !opts.raster?.has(p.id));
    if (doc.isEncrypted) throw new EncryptedPdfError();
    const pages = await out.copyPages(doc, refs.map((r) => r.index));
    refs.forEach((r, i) => copied.set(r.id, pages[i]));
  }

  const fonts = new Map<string, Promise<PDFFont>>();
  const font: FontGetter = (spec) => {
    const real = spec?.name && realFont(spec.name);
    const key = real ? `${spec!.name}:${+!!spec!.bold}${+!!spec!.italic}` : standardFont(spec);
    if (!fonts.has(key)) {
      // Inteira, sem subconjunto: os arquivos já são pequenos (só latim) e o subset do fontkit quebra em algumas fontes.
      fonts.set(key, real ? fontBytes(spec!).then((b) => out.embedFont(b, { subset: false })) : out.embedFont(standardFont(spec)));
    }
    return fonts.get(key)!;
  };
  const images = new Map<string, PDFImage>();

  for (const ref of state.pages) {
    const raster = opts.raster?.get(ref.id);
    let page: PDFPage;
    if (raster) {
      const [x0, y0, x1, y1] = raster.box;
      page = out.addPage([x1 - x0, y1 - y0]);
      page.setMediaBox(x0, y0, x1 - x0, y1 - y0);
      const img = raster.jpeg ? await out.embedJpg(raster.bytes) : await out.embedPng(raster.bytes);
      page.drawImage(img, { x: x0, y: y0, width: x1 - x0, height: y1 - y0 });
      page.setRotation(degrees(norm(raster.baseRot + ref.rot)));
    } else {
      page = out.addPage(copied.get(ref.id)!);
      page.setRotation(degrees(norm(page.getRotation().angle + ref.rot)));
    }
    const ocr = opts.ocr?.(ref);
    if (ocr?.length) await drawOcr(page, ocr, font);
    for (const a of state.annots[ref.id] ?? []) await drawAnnot(out, page, a, font, images);
    if (state.watermark?.text) drawWatermark(page, state.watermark, await font({ family: 'sans', bold: true, italic: false }));
    if (opts.badge) drawBadge(page, await font({ family: 'sans', bold: false, italic: false }));
  }

  if (opts.compressImages) await recompressImages(out);
  if (opts.password) out.encrypt({ userPassword: opts.password, ownerPassword: opts.password });
  return out.save();
}

const norm = (deg: number) => ((deg % 360) + 360) % 360;

// ---------------------------------------------------------------------------
// Formulários
// ---------------------------------------------------------------------------

/** Preenche os campos e "achata" o formulário: os valores viram parte da página, iguais em qualquer leitor. */
function fillForms(docs: (PDFDocument | null)[], values: Record<string, FormValue>): void {
  const bySrc = new Map<number, [string, FormValue][]>();
  for (const [key, v] of Object.entries(values)) {
    const i = key.indexOf(':');
    const src = Number(key.slice(0, i));
    if (!bySrc.has(src)) bySrc.set(src, []);
    bySrc.get(src)!.push([key.slice(i + 1), v]);
  }
  for (const [src, entries] of bySrc) {
    const doc = docs[src];
    if (!doc) continue;
    try {
      const form = doc.getForm();
      for (const [name, v] of entries) {
        try {
          // instanceof, não constructor.name: o build minificado troca os nomes das classes.
          const field = form.getField(name);
          if (field instanceof PDFTextField) field.setText(String(v));
          else if (field instanceof PDFCheckBox) v ? field.check() : field.uncheck();
          else if (field instanceof PDFRadioGroup && typeof v === 'string' && v) field.select(v);
          else if (field instanceof PDFDropdown && typeof v === 'string') v ? field.select(v) : field.clear();
          else if (field instanceof PDFOptionList && typeof v === 'string' && v) field.select(v);
        } catch (err) {
          console.warn('Campo não preenchido', name, err);
        }
      }
      form.flatten({ updateFieldAppearances: true });
    } catch (err) {
      console.warn('Não consegui gravar o formulário', err);
    }
  }
}

// ---------------------------------------------------------------------------
// Edições
// ---------------------------------------------------------------------------

async function drawAnnot(out: PDFDocument, page: PDFPage, a: Annot, font: FontGetter, imageCache: Map<string, PDFImage>): Promise<void> {
  switch (a.kind) {
    case 'rect': {
      const color = rgb(...hexToRgb(a.color));
      if (a.mode === 'highlight') {
        page.drawRectangle({ x: a.x, y: a.y, width: a.w, height: a.h, color, opacity: 0.45, blendMode: BlendMode.Multiply });
      } else if (a.mode === 'whiteout') {
        page.drawRectangle({ x: a.x, y: a.y, width: a.w, height: a.h, color });
      } else if (a.mode === 'redact') {
        page.drawRectangle({ x: a.x, y: a.y, width: a.w, height: a.h, color: rgb(0, 0, 0) });
      } else if (a.mode === 'underline' || a.mode === 'strike') {
        const t = Math.max(0.8, a.h * 0.08);
        const y = a.mode === 'underline' ? a.y + a.h * 0.04 : a.y + a.h * 0.42;
        page.drawRectangle({ x: a.x, y, width: a.w, height: t, color });
      } else {
        page.drawRectangle({ x: a.x, y: a.y, width: a.w, height: a.h, borderColor: color, borderWidth: a.width });
      }
      break;
    }
    case 'ink':
      strokePolylines(page, [a.points], a.color, a.width);
      break;
    case 'shape':
      if (a.shape === 'ellipse') {
        page.drawEllipse({
          x: (a.x1 + a.x2) / 2,
          y: (a.y1 + a.y2) / 2,
          xScale: Math.max(0.5, Math.abs(a.x2 - a.x1) / 2),
          yScale: Math.max(0.5, Math.abs(a.y2 - a.y1) / 2),
          borderColor: rgb(...hexToRgb(a.color)),
          borderWidth: a.width,
        });
      } else strokePolylines(page, shapeStrokes(a), a.color, a.width);
      break;
    case 'note':
      addNote(out, page, a.x, a.y, a.text, a.color);
      break;
    case 'text': {
      const color = rgb(...hexToRgb(a.color));
      let f = await font(a.font);
      // Caracteres fora das fontes padrão (grego, cirílico, ✓…): troca por uma fonte embutida parecida.
      if (!a.font?.name && !textLines(a).every((l) => fits(f, l))) {
        const family = a.font?.family ?? 'sans';
        const name = { serif: 'merriweather', mono: 'roboto-mono', sans: 'roboto' }[family];
        f = await font({ family, bold: !!a.font?.bold, italic: !!a.font?.italic, name });
      }
      textLines(a).forEach((line, i) => {
        const [x, y] = fromLocal(a, 0, -i * a.size * LINE_HEIGHT);
        const safe = encodable(f, line);
        if (safe) page.drawText(safe, { x, y, size: a.size, font: f, color, rotate: degrees(a.rot) });
      });
      break;
    }
    case 'image': {
      let img = imageCache.get(a.src);
      if (!img) {
        const bytes = dataUrlToBytes(a.src);
        img = a.src.startsWith('data:image/jpeg') ? await out.embedJpg(bytes) : await out.embedPng(bytes);
        imageCache.set(a.src, img);
      }
      page.drawImage(img, { x: a.x, y: a.y, width: a.w, height: a.h, rotate: degrees(a.rot) });
      break;
    }
  }
}

function strokePolylines(page: PDFPage, lines: number[][], color: string, width: number): void {
  const [r, g, b] = hexToRgb(color);
  const ops = [pushGraphicsState(), setStrokingRgbColor(r, g, b), setLineWidth(width), setLineCap(LineCapStyle.Round), setLineJoin(LineJoinStyle.Round)];
  for (const p of lines) {
    if (p.length < 2) continue;
    ops.push(moveTo(p[0], p[1]));
    if (p.length === 2) ops.push(lineTo(p[0] + 0.01, p[1]), closePath());
    for (let i = 2; i < p.length; i += 2) ops.push(lineTo(p[i], p[i + 1]));
  }
  ops.push(stroke(), popGraphicsState());
  page.pushOperators(...ops);
}

/** Nota adesiva como comentário de verdade (/Text), com ícone próprio para aparecer igual em todo leitor. */
function addNote(out: PDFDocument, page: PDFPage, x: number, y: number, text: string, color: string): void {
  const s = NOTE_SIZE;
  const [r, g, b] = hexToRgb(color);
  const outline = () => [moveTo(0, s), lineTo(s, s), lineTo(s, s * 0.3), lineTo(s * 0.7, 0), lineTo(0, 0), closePath()];
  const ops = [
    pushGraphicsState(),
    setFillingRgbColor(r, g, b),
    setStrokingRgbColor(0.3, 0.3, 0.3),
    setLineWidth(0.8),
    ...outline(),
    fill(),
    ...outline(),
    stroke(),
    ...[1, 2, 3].flatMap((i) => [moveTo(s * 0.2, s - s * 0.22 * i), lineTo(s * 0.8, s - s * 0.22 * i)]),
    stroke(),
    popGraphicsState(),
  ];
  const ap = out.context.formXObject(ops, { BBox: [0, 0, s, s] });
  const annot = out.context.obj({
    Type: 'Annot',
    Subtype: 'Text',
    Rect: [x, y - s, x + s, y],
    Contents: PDFHexString.fromText(text),
    T: PDFHexString.fromText('PDFZIN'),
    Name: 'Comment',
    C: [r, g, b],
    F: 4,
    AP: { N: out.context.register(ap) },
  });
  page.node.addAnnot(out.context.register(annot));
}

/** Texto do OCR, invisível, por cima da imagem: deixa o PDF pesquisável e copiável. */
async function drawOcr(page: PDFPage, lines: TextLine[], font: FontGetter): Promise<void> {
  const f = await font({ family: 'sans', bold: false, italic: false });
  for (const l of lines) {
    const safe = encodable(f, l.text);
    if (!safe.trim()) continue;
    // Ajusta o tamanho para a largura bater com a da linha na imagem.
    const w = f.widthOfTextAtSize(safe, l.size);
    const size = w > 0 ? Math.max(2, Math.min(l.size * 1.5, (l.size * l.width) / w)) : l.size;
    page.drawText(safe, { x: l.x, y: l.y, size, font: f, opacity: 0, rotate: degrees(l.rot) });
  }
}

// ---------------------------------------------------------------------------
// Marca d'água e selo
// ---------------------------------------------------------------------------

/** Caixa visível da página e uma função que leva um ponto "da tela" (u para a direita, v para cima) ao PDF. */
function displayFrame(page: PDFPage) {
  const { x: x0, y: y0, width: w, height: h } = page.getCropBox();
  const x1 = x0 + w, y1 = y0 + h;
  const rot = norm(page.getRotation().angle);
  const at = (u: number, v: number): [number, number] => {
    if (rot === 90) return [x1 - v, y0 + u];
    if (rot === 180) return [x1 - u, y1 - v];
    if (rot === 270) return [x0 + v, y1 - u];
    return [x0 + u, y0 + v];
  };
  return { dw: rot % 180 ? h : w, dh: rot % 180 ? w : h, rot, at };
}

function drawWatermark(page: PDFPage, wm: Watermark, f: PDFFont): void {
  const { dw, dh, rot, at } = displayFrame(page);
  const text = encodable(f, wm.text);
  const w = f.widthOfTextAtSize(text, wm.size);
  // Na tela: texto a 45°, centrado. Calcula o começo no sistema da tela e converte para o PDF.
  const t = Math.PI / 4;
  const u = dw / 2 - (w / 2) * Math.cos(t) + wm.size * 0.35 * Math.sin(t);
  const v = dh / 2 - (w / 2) * Math.sin(t) - wm.size * 0.35 * Math.cos(t);
  const [x, y] = at(u, v);
  page.drawText(text, { x, y, size: wm.size, font: f, color: rgb(...hexToRgb(wm.color)), opacity: wm.opacity, rotate: degrees(45 + rot) });
}

function drawBadge(page: PDFPage, f: PDFFont): void {
  const { dw, rot, at } = displayFrame(page);
  const text = 'Editado com PDFZIN · mauricioaugustobr.github.io/pdfzin';
  const size = 6.5;
  const [x, y] = at(dw - f.widthOfTextAtSize(text, size) - 10, 8);
  page.drawText(text, { x, y, size, font: f, color: rgb(0.55, 0.55, 0.58), rotate: degrees(rot) });
}

// ---------------------------------------------------------------------------
// Compressão
// ---------------------------------------------------------------------------

const MAX_IMAGE_SIDE = 1800;
const JPEG_QUALITY = 0.68;

/** Recomprime as fotos (JPEG e imagens sem perda RGB/cinza) em JPEG menor, só quando fica menor mesmo. */
async function recompressImages(doc: PDFDocument): Promise<void> {
  const name = (n: string) => PDFName.of(n);
  for (const [ref, obj] of doc.context.enumerateIndirectObjects()) {
    if (!(obj instanceof PDFRawStream)) continue;
    const dict = obj.dict;
    if (dict.get(name('Subtype')) !== name('Image')) continue;
    if (dict.get(name('ImageMask')) || dict.get(name('Decode')) || dict.get(name('SMask')) || dict.get(name('Mask'))) continue;
    const bpc = dict.lookupMaybe(name('BitsPerComponent'), PDFNumber)?.asNumber();
    const cs = dict.get(name('ColorSpace'));
    const gray = cs === name('DeviceGray');
    if (bpc !== 8 || (!gray && cs !== name('DeviceRGB'))) continue;
    const rawFilter = dict.get(name('Filter'));
    const filter = rawFilter instanceof PDFArray && rawFilter.size() === 1 ? rawFilter.get(0) : rawFilter;
    const w = dict.lookupMaybe(name('Width'), PDFNumber)?.asNumber() ?? 0;
    const h = dict.lookupMaybe(name('Height'), PDFNumber)?.asNumber() ?? 0;
    if (!w || !h || w * h < 40_000) continue;
    try {
      let bitmap: ImageBitmap;
      if (filter === name('DCTDecode')) {
        bitmap = await createImageBitmap(new Blob([obj.contents as BlobPart], { type: 'image/jpeg' }));
      } else if (filter === name('FlateDecode') && !dict.get(name('DecodeParms'))) {
        const raw = await inflate(obj.contents);
        const n = gray ? 1 : 3;
        if (raw.length < w * h * n) continue;
        const rgba = new Uint8ClampedArray(w * h * 4);
        for (let i = 0, j = 0; i < w * h; i++, j += n) {
          rgba[i * 4] = raw[j];
          rgba[i * 4 + 1] = raw[j + (gray ? 0 : 1)];
          rgba[i * 4 + 2] = raw[j + (gray ? 0 : 2)];
          rgba[i * 4 + 3] = 255;
        }
        bitmap = await createImageBitmap(new ImageData(rgba, w, h));
      } else continue;
      const k = Math.min(1, MAX_IMAGE_SIDE / Math.max(w, h));
      const nw = Math.max(1, Math.round(w * k)), nh = Math.max(1, Math.round(h * k));
      const canvas = new OffscreenCanvas(nw, nh);
      canvas.getContext('2d')!.drawImage(bitmap, 0, 0, nw, nh);
      bitmap.close();
      const jpeg = new Uint8Array(await (await canvas.convertToBlob({ type: 'image/jpeg', quality: JPEG_QUALITY })).arrayBuffer());
      if (jpeg.length >= obj.contents.length * 0.9) continue;
      const nd = dict.clone(doc.context) as PDFDict;
      nd.set(name('Filter'), name('DCTDecode'));
      nd.delete(name('DecodeParms'));
      nd.set(name('Width'), PDFNumber.of(nw));
      nd.set(name('Height'), PDFNumber.of(nh));
      nd.set(name('ColorSpace'), name('DeviceRGB'));
      nd.set(name('Length'), PDFNumber.of(jpeg.length));
      doc.context.assign(ref, PDFRawStream.of(nd, jpeg));
    } catch (err) {
      console.warn('Imagem mantida como estava', err);
    }
  }
}

async function inflate(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

// ---------------------------------------------------------------------------
// Fontes e utilidades
// ---------------------------------------------------------------------------

const STANDARD: Record<FontSpec['family'], StandardFonts[]> = {
  // normal, negrito, itálico, negrito + itálico
  sans: [StandardFonts.Helvetica, StandardFonts.HelveticaBold, StandardFonts.HelveticaOblique, StandardFonts.HelveticaBoldOblique],
  serif: [StandardFonts.TimesRoman, StandardFonts.TimesRomanBold, StandardFonts.TimesRomanItalic, StandardFonts.TimesRomanBoldItalic],
  mono: [StandardFonts.Courier, StandardFonts.CourierBold, StandardFonts.CourierOblique, StandardFonts.CourierBoldOblique],
};

function standardFont(spec?: FontSpec): StandardFonts {
  return STANDARD[spec?.family ?? 'sans'][(spec?.bold ? 1 : 0) + (spec?.italic ? 2 : 0)];
}

const charSets = new WeakMap<PDFFont, Set<number> | null>();

function fits(font: PDFFont, text: string): boolean {
  // Fonte embutida: o fontkit não reclama de caractere que falta (sai um quadradinho), então confere o mapa de caracteres.
  if (!charSets.has(font)) {
    let set: Set<number> | null = null;
    try {
      set = new Set(font.getCharacterSet());
    } catch {
      set = null;
    }
    charSets.set(font, set);
  }
  const set = charSets.get(font);
  if (set) {
    for (const ch of text) if (!/\s/.test(ch) && !set.has(ch.codePointAt(0)!)) return false;
    return true;
  }
  try {
    font.encodeText(text);
    return true;
  } catch {
    return false;
  }
}

/** Troca por "?" o que a fonte não consegue escrever (nas fontes padrão: o que fica fora do WinAnsi). */
function encodable(font: PDFFont, text: string): string {
  if (fits(font, text)) return text;
  let out = '';
  for (const ch of text) out += fits(font, ch) ? ch : '?';
  return out;
}

function dataUrlToBytes(dataUrl: string): Uint8Array {
  const bin = atob(dataUrl.slice(dataUrl.indexOf(',') + 1));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

/** Imagens viram páginas A4 (em pé ou deitada, conforme a imagem), com a imagem centrada. */
export async function imagesToPdf(images: { bytes: Uint8Array; jpeg: boolean }[]): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.setProducer('PDFZIN (https://github.com/mauricioaugustobr/pdfzin)');
  for (const im of images) {
    const img = im.jpeg ? await doc.embedJpg(im.bytes) : await doc.embedPng(im.bytes);
    const [pw, ph] = img.width > img.height ? [841.89, 595.28] : [595.28, 841.89];
    const k = Math.min((pw - 36) / img.width, (ph - 36) / img.height);
    const w = img.width * k, h = img.height * k;
    doc.addPage([pw, ph]).drawImage(img, { x: (pw - w) / 2, y: (ph - h) / 2, width: w, height: h });
  }
  return doc.save();
}

/** PDF de exemplo, para quem quer testar sem ter um arquivo à mão. */
export async function samplePdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.setTitle('Exemplo do PDFZIN');
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const pages = [
    ['Bem-vindo ao PDFZIN', [
      'Este é um PDF de exemplo para você testar o editor.',
      'Experimente:',
      '• Editar texto: clique em "Aa Editar texto" e depois nesta frase.',
      '• Texto: clique em "T Texto" e escolha uma das fontes.',
      '• Marca-texto, sublinhado e tachado: arraste por cima desta frase.',
      '• Formas: setas, linhas, círculos, certo e errado.',
      '• Assinatura: desenhe a sua, ela fica guardada para a próxima vez.',
      '• Tarja: esconda dados sensíveis de verdade.',
      '• Páginas: gire, reordene, extraia ou divida o PDF.',
      '',
      'Quando terminar, clique em "Baixar PDF".',
      'Nada sai do seu computador: tudo roda no navegador.',
    ]],
    ['Contrato de exemplo', [
      'Cláusula 1. As partes acordam que este documento é só um teste.',
      'Cláusula 2. Ação, atenção, coração: acentos funcionam normalmente.',
      'Cláusula 3. Preencha o formulário e assine abaixo.',
      '',
      '',
      '',
      '',
      '',
      '_____________________________________',
      'Assinatura',
    ]],
    ['Página 3', ['Mova esta página para cima ou para baixo na lista ao lado.']],
  ] as const;
  for (const [title, lines] of pages) {
    const page = doc.addPage([595.28, 841.89]);
    page.drawRectangle({ x: 0, y: 781, width: 595.28, height: 61, color: rgb(0.086, 0.094, 0.114) });
    page.drawText('PDFZIN', { x: 48, y: 803, size: 20, font: bold, color: rgb(1, 0.42, 0.21) });
    page.drawText(title, { x: 48, y: 720, size: 26, font: bold, color: rgb(0.1, 0.1, 0.12) });
    lines.forEach((l, i) => page.drawText(l, { x: 48, y: 680 - i * 24, size: 13, font, color: rgb(0.2, 0.2, 0.24) }));
  }
  // Um formulário simples na página 2, para testar o preenchimento.
  const form = doc.getForm();
  const p2 = doc.getPage(1);
  const gray = rgb(0.2, 0.2, 0.24);
  p2.drawText('Nome:', { x: 48, y: 586, size: 12, font, color: gray });
  form.createTextField('nome').addToPage(p2, { x: 100, y: 580, width: 260, height: 22, font });
  p2.drawText('Li e aceito os termos', { x: 72, y: 548, size: 12, font, color: gray });
  form.createCheckBox('aceito').addToPage(p2, { x: 48, y: 545, width: 16, height: 16 });
  return doc.save();
}
