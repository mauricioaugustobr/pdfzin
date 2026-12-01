import './style.css';
import { PDFDocument, degrees } from '@cantoo/pdf-lib';
import { drawAnnots, drawSelection, drawWatermark } from './draw';
import { canvasBytes, download, isImage, isPdf, parseRanges, zip } from './files';
import { REAL_FONTS, ensureFontLoaded, realFont } from './fonts';
import { NOTE_SIZE, fontFamily, hitTest, moveAnnot, resizeHandle, toLocal, uid } from './geometry';
import { ocrPage } from './ocr';
import { normalize, openPdf, pdfjs } from './pdf';
import type { PDFDocumentProxy, PDFPageProxy } from './pdf';
import { initPwa } from './pwa';
import { EncryptedPdfError, buildPdf, imagesToPdf, samplePdf } from './save';
import type { BuildOptions, RasterPage } from './save';
import { lineAt, lineCorners, lineCover, sampleColors, textLinesOf } from './textedit';
import type { TextLine } from './textedit';
import type { Annot, DocState, FontSpec, ImageAnnot, NoteAnnot, PageRef, RectAnnot, ShapeAnnot, ShapeKind, TextAnnot, Tool } from './types';

// ---------------------------------------------------------------------------
// Estado
// ---------------------------------------------------------------------------

/** Um campo de formulário como o PDF.js descreve (só o que usamos). */
interface FieldWidget {
  id: string;
  name: string;
  type: string;
  value: unknown;
  page: number;
  exportValues?: string;
  items?: { exportValue: string; displayValue: string }[];
  editable?: boolean;
}

interface Source {
  name: string;
  bytes: Uint8Array;
  doc: PDFDocumentProxy;
  password?: string;
  fields: FieldWidget[];
}

interface PageView {
  ref: PageRef;
  page: PDFPageProxy;
  el: HTMLDivElement;
  canvas: HTMLCanvasElement;
  overlay: HTMLCanvasElement;
  textEl: HTMLDivElement;
  viewport: ReturnType<PDFPageProxy['getViewport']>;
  rendered: boolean;
  task: { cancel(): void } | null;
  textDivs: HTMLElement[];
}

let sources: Source[] = [];
let state: DocState = { pages: [], annots: {} };
let undoStack: string[] = [];
let redoStack: string[] = [];
let tool: Tool = 'read';
let scale = 1;
let dirty = false;
let selected: { pageId: string; annotId: string } | null = null;
let currentPageId: string | null = null;
const views = new Map<string, PageView>();
const pageCache = new Map<string, PDFPageProxy>();
const textCache = new Map<string, string>();
const lineCache = new Map<string, TextLine[] | Promise<TextLine[]>>();
/** Texto reconhecido por OCR, por página de origem. */
const ocrCache = new Map<string, TextLine[]>();

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const viewer = $('viewer');
const pagesEl = $('pages');
const thumbsEl = $('thumbs');
const colorInput = $<HTMLInputElement>('color');
const sizeInput = $<HTMLInputElement>('font-size');
const strokeInput = $<HTMLInputElement>('stroke');
const fontInput = $<HTMLSelectElement>('font-name');
const boldInput = $<HTMLInputElement>('font-bold');
const italicInput = $<HTMLInputElement>('font-italic');
const shapeInput = $<HTMLSelectElement>('shape-kind');
const searchInput = $<HTMLInputElement>('search');

// ---------------------------------------------------------------------------
// Utilidades de interface
// ---------------------------------------------------------------------------

let toastTimer = 0;
function toast(msg: string, error = false): void {
  const el = $('toast');
  el.textContent = msg;
  el.classList.toggle('error', error);
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => el.classList.remove('show'), error ? 6000 : 2600);
}

function pageKey(ref: PageRef): string {
  return `${ref.src}:${ref.index}`;
}

async function getPage(ref: PageRef): Promise<PDFPageProxy> {
  const key = pageKey(ref);
  let p = pageCache.get(key);
  if (!p) {
    p = await sources[ref.src].doc.getPage(ref.index + 1);
    pageCache.set(key, p);
  }
  return p;
}

function rotationOf(page: PDFPageProxy, ref: PageRef): number {
  return (page.rotate + ref.rot) % 360;
}

function annotsOf(pageId: string): Annot[] {
  return (state.annots[pageId] ??= []);
}

function findSelected(): Annot | null {
  if (!selected) return null;
  return state.annots[selected.pageId]?.find((a) => a.id === selected!.annotId) ?? null;
}

function updateButtons(): void {
  const has = state.pages.length > 0;
  $<HTMLButtonElement>('btn-save').disabled = !has;
  $<HTMLButtonElement>('btn-merge').disabled = !has;
  $<HTMLButtonElement>('btn-blank').disabled = !has;
  $<HTMLButtonElement>('btn-undo').disabled = !undoStack.length;
  $<HTMLButtonElement>('btn-redo').disabled = !redoStack.length;
  $<HTMLButtonElement>('btn-delete').disabled = !findSelected();
  for (const id of ['m-extract', 'm-export', 'm-ocr', 'btn-date']) $<HTMLButtonElement>(id).disabled = !has;
  $<HTMLButtonElement>('m-forms').disabled = !sources.some((s, i) => s.fields.length && state.pages.some((p) => p.src === i));
  searchInput.disabled = !has;
  $('empty').hidden = has;
  $('page-count').textContent = has ? String(state.pages.length) : '';
  $('filename').textContent = sources[0]?.name ?? '';
  document.title = sources[0] ? `${dirty ? '• ' : ''}${sources[0].name} — PDFZIN` : 'PDFZIN — leitor e editor de PDF grátis e open source';
}

// ---------------------------------------------------------------------------
// Histórico (desfazer/refazer)
// ---------------------------------------------------------------------------

const snapshot = () => JSON.stringify(state);

/** Guarda o estado antes de uma mudança. Devolve uma função que descarta o ponto se nada mudou. */
function checkpoint(): () => void {
  const before = snapshot();
  undoStack.push(before);
  if (undoStack.length > 200) undoStack.shift();
  redoStack = [];
  return () => {
    if (snapshot() === before) undoStack.pop();
    else markDirty();
    updateButtons();
  };
}

function markDirty(): void {
  dirty = true;
  updateButtons();
}

async function restore(json: string): Promise<void> {
  const next: DocState = JSON.parse(json);
  const samePages = JSON.stringify(next.pages) === JSON.stringify(state.pages);
  const sameForms = JSON.stringify(next.forms ?? {}) === JSON.stringify(state.forms ?? {});
  state = next;
  selected = null;
  dirty = true;
  if (!sameForms) syncFormStorage();
  if (samePages && sameForms) views.forEach(drawOverlay);
  else await rebuild(!sameForms);
  updateButtons();
}

async function undo(): Promise<void> {
  const prev = undoStack.pop();
  if (prev === undefined) return;
  redoStack.push(snapshot());
  await restore(prev);
}

async function redo(): Promise<void> {
  const next = redoStack.pop();
  if (next === undefined) return;
  undoStack.push(snapshot());
  await restore(next);
}

// ---------------------------------------------------------------------------
// Abrir arquivos
// ---------------------------------------------------------------------------

async function loadSource(bytes: Uint8Array, name: string): Promise<number> {
  const { doc, password } = await openPdf(bytes, (retry) =>
    prompt(retry ? 'Senha incorreta. Tente de novo:' : `"${name}" é protegido por senha. Digite a senha:`)
  );
  sources.push({ name, bytes, doc, password, fields: await fieldsOf(doc) });
  return sources.length - 1;
}

/** Campos de formulário do PDF (vazio quando não tem). */
async function fieldsOf(doc: PDFDocumentProxy): Promise<FieldWidget[]> {
  try {
    // O PDF.js 6 devolve um Map; versões antigas, um objeto.
    const all = (await doc.getFieldObjects()) as unknown as Map<string, Omit<FieldWidget, 'name'>[]> | Record<string, Omit<FieldWidget, 'name'>[]> | null;
    const entries = all instanceof Map ? [...all.entries()] : Object.entries(all ?? {});
    const out: FieldWidget[] = [];
    for (const [name, list] of entries)
      for (const w of list) if (w.type && w.page >= 0 && w.id) out.push({ ...w, name });
    return out;
  } catch {
    return [];
  }
}

async function openFile(file: File): Promise<void> {
  if (dirty && !confirm('Você tem edições não salvas. Abrir outro arquivo mesmo assim?')) return;
  try {
    if (isImage(file)) return await openImages([file]);
    const bytes = new Uint8Array(await file.arrayBuffer());
    await openBytes(bytes, file.name);
  } catch (err) {
    console.error(err);
    toast(`Não consegui abrir "${file.name}". Ele é mesmo um PDF?`, true);
  }
}

async function openBytes(bytes: Uint8Array, name: string): Promise<void> {
  const old = sources;
  sources = [];
  try {
    const src = await loadSource(bytes, name);
    old.forEach((s) => s.doc.loadingTask.destroy());
    pageCache.clear();
    textCache.clear();
    lineCache.clear();
    ocrCache.clear();
    thumbCache.clear();
    const n = sources[src].doc.numPages;
    state = { pages: Array.from({ length: n }, (_, i) => ({ id: uid(), src, index: i, rot: 0 })), annots: {} };
    undoStack = [];
    redoStack = [];
    selected = null;
    dirty = false;
    clearSearch();
    // Ajusta à largura, sem passar de 130% em telas largas.
    scale = Math.min(1.3, await fitWidthScale());
    await rebuild();
    viewer.scrollTop = 0;
    updateButtons();
    if (sources[src].fields.length) toast('Este PDF tem formulário: preencha em "Mais › Preencher formulário".');
  } catch (err) {
    sources = old;
    throw err;
  }
}

/** Imagens viram um PDF (uma por página): abre como documento novo ou junta no final do aberto. */
async function openImages(files: File[], append = false): Promise<void> {
  const images: { bytes: Uint8Array; jpeg: boolean }[] = [];
  for (const f of files) {
    try {
      const { src } = await prepareImage(f);
      const jpeg = src.startsWith('data:image/jpeg');
      images.push({ bytes: new Uint8Array(await (await fetch(src)).arrayBuffer()), jpeg });
    } catch {
      toast(`Não consegui ler a imagem "${f.name}".`, true);
    }
  }
  if (!images.length) return;
  const bytes = await imagesToPdf(images);
  const name = files.length === 1 ? files[0].name.replace(/\.\w+$/, '.pdf') : 'imagens.pdf';
  if (!append || !state.pages.length) return openBytes(bytes, name);
  const done = checkpoint();
  const src = await loadSource(bytes, name);
  for (let i = 0; i < images.length; i++) state.pages.push({ id: uid(), src, index: i, rot: 0 });
  done();
  await rebuild();
  toast(images.length > 1 ? `${images.length} imagens adicionadas no final.` : 'Imagem adicionada no final.');
}

async function mergeFiles(files: FileList | File[]): Promise<void> {
  const list = Array.from(files);
  const imgs = list.filter((f) => !isPdf(f) && isImage(f));
  const done = checkpoint();
  let added = 0;
  for (const file of list.filter(isPdf)) {
    try {
      const src = await loadSource(new Uint8Array(await file.arrayBuffer()), file.name);
      for (let i = 0; i < sources[src].doc.numPages; i++) state.pages.push({ id: uid(), src, index: i, rot: 0 });
      added++;
    } catch (err) {
      console.error(err);
      toast(`Não consegui juntar "${file.name}".`, true);
    }
  }
  done();
  if (added) {
    await rebuild();
    toast(added > 1 ? `${added} PDFs adicionados no final.` : 'PDF adicionado no final.');
  }
  if (imgs.length) await openImages(imgs, true);
}

async function insertBlank(): Promise<void> {
  const at = currentPageId ? state.pages.findIndex((p) => p.id === currentPageId) : state.pages.length - 1;
  const ref = state.pages[at];
  const base = ref ? await getPage(ref) : null;
  const [x0, y0, x1, y1] = base?.view ?? [0, 0, 595.28, 841.89];
  const doc = await PDFDocument.create();
  const page = doc.addPage([x1 - x0, y1 - y0]);
  if (base) page.setRotation(degrees(rotationOf(base, ref)));
  const src = await loadSource(await doc.save(), 'em-branco.pdf');
  const done = checkpoint();
  const id = uid();
  state.pages.splice(at + 1, 0, { id, src, index: 0, rot: 0 });
  done();
  await rebuild();
  scrollToPage(id);
}

// ---------------------------------------------------------------------------
// Visualização das páginas
// ---------------------------------------------------------------------------

const observer = new IntersectionObserver(
  (entries) => {
    for (const e of entries) {
      const view = views.get((e.target as HTMLElement).dataset.id!);
      if (!view) continue;
      if (e.isIntersecting) renderPage(view);
      else unrenderPage(view);
    }
  },
  { root: viewer, rootMargin: '800px 0px' }
);

async function fitWidthScale(): Promise<number> {
  if (!state.pages.length && !sources.length) return 1;
  const ref = state.pages[0] ?? { id: '', src: sources.length - 1, index: 0, rot: 0 };
  const page = await getPage(ref);
  const vp = page.getViewport({ scale: 1, rotation: rotationOf(page, ref) });
  const avail = viewer.clientWidth - 48;
  return Math.max(0.25, Math.min(2.5, avail / vp.width));
}

/** Remonta as páginas. `formsChanged`: as miniaturas também precisam mostrar os campos preenchidos. */
async function rebuild(formsChanged = false): Promise<void> {
  if (formsChanged) thumbCache.clear();
  const keepId = currentPageId;
  const keepRatio = keepId && views.get(keepId) ? (viewer.scrollTop - views.get(keepId)!.el.offsetTop) / views.get(keepId)!.el.offsetHeight : 0;
  closeTextEditor(true);
  for (const v of views.values()) {
    v.task?.cancel();
    observer.unobserve(v.el);
  }
  views.clear();
  const pages = await Promise.all(state.pages.map(getPage));
  const frag = document.createDocumentFragment();
  state.pages.forEach((ref, i) => {
    const page = pages[i];
    const viewport = page.getViewport({ scale, rotation: rotationOf(page, ref) });
    const el = document.createElement('div');
    el.className = 'page';
    el.dataset.id = ref.id;
    el.style.width = `${Math.floor(viewport.width)}px`;
    el.style.height = `${Math.floor(viewport.height)}px`;
    el.style.setProperty('--scale-factor', String(scale));
    el.style.setProperty('--total-scale-factor', String(scale));
    el.setAttribute('aria-label', `Página ${i + 1}`);
    const canvas = document.createElement('canvas');
    canvas.className = 'pdf';
    const textEl = document.createElement('div');
    textEl.className = 'textLayer';
    const overlay = document.createElement('canvas');
    overlay.className = 'overlay';
    el.append(canvas, textEl, overlay);
    frag.append(el);
    const view: PageView = { ref, page, el, canvas, overlay, textEl, viewport, rendered: false, task: null, textDivs: [] };
    views.set(ref.id, view);
    bindOverlay(view);
  });
  pagesEl.replaceChildren(frag);
  views.forEach((v) => observer.observe(v.el));
  $('zoom-label').textContent = `${Math.round(scale * 100)}%`;
  if (keepId && views.has(keepId)) {
    const el = views.get(keepId)!.el;
    viewer.scrollTop = el.offsetTop + keepRatio * el.offsetHeight;
  }
  currentPageId = keepId && views.has(keepId) ? keepId : state.pages[0]?.id ?? null;
  buildThumbs();
  updatePageInfo();
  updateButtons();
}

function outputScale(view: PageView): number {
  const dpr = window.devicePixelRatio || 1;
  const maxPixels = 16_000_000;
  const px = view.viewport.width * view.viewport.height * dpr * dpr;
  return px > maxPixels ? dpr * Math.sqrt(maxPixels / px) : dpr;
}

async function renderPage(view: PageView): Promise<void> {
  if (view.rendered) return;
  view.rendered = true;
  const os = outputScale(view);
  const { canvas, viewport } = view;
  canvas.width = Math.floor(viewport.width * os);
  canvas.height = Math.floor(viewport.height * os);
  view.overlay.width = canvas.width;
  view.overlay.height = canvas.height;
  drawOverlay(view);
  const task = view.page.render({
    canvas,
    viewport,
    transform: os !== 1 ? [os, 0, 0, os, 0, 0] : undefined,
    // Desenha os campos de formulário com os valores preenchidos no PDFZIN.
    annotationMode: pdfjs.AnnotationMode.ENABLE_STORAGE,
  });
  view.task = task;
  try {
    await task.promise;
  } catch (err) {
    if ((err as Error)?.name !== 'RenderingCancelledException') console.error(err);
    return;
  } finally {
    if (view.task === task) view.task = null;
  }
  if (!view.rendered) return;
  try {
    const tl = new pdfjs.TextLayer({ textContentSource: view.page.streamTextContent(), container: view.textEl, viewport });
    await tl.render();
    view.textDivs = tl.textDivs;
    applySearchHighlight(view);
  } catch (err) {
    console.warn('Camada de texto indisponível nesta página', err);
  }
}

function unrenderPage(view: PageView): void {
  if (!view.rendered) return;
  view.rendered = false;
  view.task?.cancel();
  view.canvas.width = view.canvas.height = 0;
  view.overlay.width = view.overlay.height = 0;
  view.textEl.replaceChildren();
  view.textDivs = [];
}

function drawOverlay(view: PageView): void {
  const { overlay, viewport } = view;
  if (!overlay.width) return;
  const ctx = overlay.getContext('2d')!;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, overlay.width, overlay.height);
  const k = overlay.width / viewport.width;
  const t = viewport.transform;
  ctx.setTransform(t[0] * k, t[1] * k, t[2] * k, t[3] * k, t[4] * k, t[5] * k);
  const list = (state.annots[view.ref.id] ?? []).filter((a) => a !== editor?.annot);
  if (editor?.replace && editor.view === view) list.push(editor.replace.cover);
  drawAnnots(ctx, list, () => drawOverlay(view));
  if (state.watermark?.text) drawWatermark(ctx, state.watermark, view.page.view, rotationOf(view.page, view.ref));
  const sel = findSelected();
  if (sel && selected?.pageId === view.ref.id) drawSelection(ctx, sel, 1 / scale);
  if (hoverLine?.pageId === view.ref.id && !editor) drawLineHint(ctx, hoverLine.line, 1 / scale);
}

function drawLineHint(ctx: CanvasRenderingContext2D, l: TextLine, px: number): void {
  ctx.save();
  ctx.strokeStyle = '#2f6bff';
  ctx.fillStyle = 'rgb(47 107 255 / 0.08)';
  ctx.lineWidth = 1.5 * px;
  ctx.setLineDash([4 * px, 3 * px]);
  ctx.beginPath();
  lineCorners(l).forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
  ctx.restore();
}

function setScale(next: number): void {
  next = Math.max(0.25, Math.min(5, Math.round(next * 100) / 100));
  if (next === scale || !state.pages.length) return;
  scale = next;
  rebuild();
}

function updatePageInfo(): void {
  const i = state.pages.findIndex((p) => p.id === currentPageId);
  $('page-info').textContent = state.pages.length ? `${i + 1} / ${state.pages.length}` : '';
  thumbsEl.querySelectorAll('.thumb').forEach((li) => li.classList.toggle('current', (li as HTMLElement).dataset.id === currentPageId));
}

function scrollToPage(id: string): void {
  const v = views.get(id);
  if (!v) return;
  viewer.scrollTo({ top: v.el.offsetTop - 12 });
  currentPageId = id;
  updatePageInfo();
}

viewer.addEventListener('scroll', () => {
  const mark = viewer.scrollTop + viewer.clientHeight / 3;
  let cur: string | null = null;
  for (const v of views.values()) {
    if (v.el.offsetTop <= mark) cur = v.ref.id;
    else break;
  }
  if (cur && cur !== currentPageId) {
    currentPageId = cur;
    updatePageInfo();
    thumbsEl.querySelector<HTMLElement>(`.thumb[data-id="${cur}"]`)?.scrollIntoView({ block: 'nearest' });
  }
});

// ---------------------------------------------------------------------------
// Miniaturas e operações de página
// ---------------------------------------------------------------------------

const thumbCache = new Map<string, HTMLCanvasElement>();
const thumbObserver = new IntersectionObserver(
  (entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      thumbObserver.unobserve(e.target);
      renderThumb(e.target as HTMLLIElement);
    }
  },
  { root: thumbsEl, rootMargin: '400px 0px' }
);

async function renderThumb(li: HTMLLIElement): Promise<void> {
  const ref = state.pages.find((p) => p.id === li.dataset.id);
  if (!ref) return;
  const page = await getPage(ref);
  const rotation = rotationOf(page, ref);
  const key = `${pageKey(ref)}:${rotation}`;
  const frame = li.querySelector('canvas')!;
  let cached = thumbCache.get(key);
  if (!cached) {
    const vp1 = page.getViewport({ scale: 1, rotation });
    const vp = page.getViewport({ scale: (140 * 2) / vp1.width, rotation });
    cached = document.createElement('canvas');
    cached.width = Math.floor(vp.width);
    cached.height = Math.floor(vp.height);
    await page.render({ canvas: cached, viewport: vp, annotationMode: pdfjs.AnnotationMode.ENABLE_STORAGE }).promise.catch(() => undefined);
    thumbCache.set(key, cached);
  }
  frame.width = cached.width;
  frame.height = cached.height;
  frame.style.width = `${cached.width / 2}px`;
  frame.getContext('2d')!.drawImage(cached, 0, 0);
}

let dragId: string | null = null;

function buildThumbs(): void {
  const frag = document.createDocumentFragment();
  state.pages.forEach((ref, i) => {
    const li = document.createElement('li');
    li.className = 'thumb';
    li.dataset.id = ref.id;
    li.draggable = true;
    const frame = document.createElement('canvas');
    frame.className = 'frame';
    frame.width = 140;
    frame.height = 180;
    frame.style.width = '140px';
    frame.tabIndex = 0;
    frame.setAttribute('role', 'button');
    frame.setAttribute('aria-label', `Ir para a página ${i + 1}`);
    frame.addEventListener('click', () => {
      scrollToPage(ref.id);
      if (window.innerWidth <= 800) $('sidebar').classList.add('closed');
    });
    frame.addEventListener('keydown', (e) => e.key === 'Enter' && scrollToPage(ref.id));
    const num = document.createElement('span');
    num.className = 'num';
    num.textContent = String(i + 1);
    const ops = document.createElement('div');
    ops.className = 'ops';
    const op = (label: string, title: string, fn: () => void, disabled = false) => {
      const b = document.createElement('button');
      b.textContent = label;
      b.title = title;
      b.setAttribute('aria-label', `${title} (página ${i + 1})`);
      b.disabled = disabled;
      b.addEventListener('click', fn);
      ops.append(b);
    };
    op('⟲', 'Girar para a esquerda', () => rotatePage(ref.id, -90));
    op('⟳', 'Girar para a direita', () => rotatePage(ref.id, 90));
    op('↑', 'Mover para cima', () => movePage(ref.id, i - 1), i === 0);
    op('↓', 'Mover para baixo', () => movePage(ref.id, i + 1), i === state.pages.length - 1);
    op('✕', 'Excluir página', () => deletePage(ref.id), state.pages.length === 1);
    li.append(frame, num, ops);
    li.addEventListener('dragstart', (e) => {
      dragId = ref.id;
      e.dataTransfer?.setData('text/plain', ref.id);
    });
    li.addEventListener('dragover', (e) => {
      if (!dragId) return;
      e.preventDefault();
      li.classList.add('drop-before');
    });
    li.addEventListener('dragleave', () => li.classList.remove('drop-before'));
    li.addEventListener('drop', (e) => {
      e.preventDefault();
      li.classList.remove('drop-before');
      if (!dragId || dragId === ref.id) return;
      const from = state.pages.findIndex((p) => p.id === dragId);
      let to = state.pages.findIndex((p) => p.id === ref.id);
      if (from < to) to--;
      movePage(dragId, to);
      dragId = null;
    });
    li.addEventListener('dragend', () => (dragId = null));
    frag.append(li);
    thumbObserver.observe(li);
  });
  thumbsEl.replaceChildren(frag);
  updatePageInfo();
}

async function rotatePage(id: string, delta: number): Promise<void> {
  const done = checkpoint();
  const ref = state.pages.find((p) => p.id === id)!;
  ref.rot = (((ref.rot + delta) % 360) + 360) % 360;
  done();
  await rebuild();
}

async function movePage(id: string, to: number): Promise<void> {
  const from = state.pages.findIndex((p) => p.id === id);
  if (from < 0 || to < 0 || to >= state.pages.length || to === from) return;
  const done = checkpoint();
  const [ref] = state.pages.splice(from, 1);
  state.pages.splice(to, 0, ref);
  done();
  await rebuild();
}

async function deletePage(id: string): Promise<void> {
  if (state.pages.length <= 1) return;
  const done = checkpoint();
  const i = state.pages.findIndex((p) => p.id === id);
  state.pages.splice(i, 1);
  delete state.annots[id];
  if (selected?.pageId === id) selected = null;
  if (currentPageId === id) currentPageId = state.pages[Math.min(i, state.pages.length - 1)].id;
  done();
  await rebuild();
  toast('Página excluída. Ctrl+Z desfaz.');
}

// ---------------------------------------------------------------------------
// Ferramentas de edição
// ---------------------------------------------------------------------------

function setTool(next: Tool): void {
  closeTextEditor(true);
  setHoverLine(null);
  tool = next;
  viewer.dataset.tool = next;
  document.querySelectorAll<HTMLButtonElement>('.tool').forEach((b) => {
    const on = b.dataset.tool === next;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', String(on));
  });
  if (next !== 'select' && selected) select(null);
  const yellow = next === 'highlight' || next === 'note';
  if (yellow && colorInput.value === '#d62828') colorInput.value = '#ffd400';
  else if (!yellow && colorInput.value === '#ffd400') colorInput.value = '#d62828';
  $('shape-wrap').hidden = next !== 'shape';
  if (next === 'redact' && !redactHintShown) {
    redactHintShown = true;
    toast('Tarja: no PDF baixado, a página com tarja vira imagem e o que estiver embaixo some de verdade.');
  }
}

let redactHintShown = false;

/** Fonte escolhida na barra. */
function currentFont(): FontSpec {
  const v = fontInput.value;
  const real = realFont(v);
  const family = real ? real.family : ((v || 'sans') as FontSpec['family']);
  return { family, bold: boldInput.checked, italic: italicInput.checked && (!real || real.italic), ...(real ? { name: real.key } : {}) };
}

function showFont(f?: FontSpec): void {
  fontInput.value = f?.name && realFont(f.name) ? f.name : f?.family ?? 'sans';
  boldInput.checked = !!f?.bold;
  italicInput.checked = !!f?.italic;
}

const hasColorAndWidth = (a: Annot) =>
  a.kind === 'ink' || a.kind === 'shape' || (a.kind === 'rect' && a.mode !== 'whiteout' && a.mode !== 'redact');

function select(sel: { pageId: string; annotId: string } | null): void {
  const prev = selected?.pageId;
  selected = sel;
  if (prev && views.get(prev)) drawOverlay(views.get(prev)!);
  if (sel && views.get(sel.pageId)) drawOverlay(views.get(sel.pageId)!);
  const a = findSelected();
  if (a?.kind === 'text') {
    sizeInput.value = String(a.size);
    colorInput.value = a.color;
    showFont(a.font);
  } else if (a?.kind === 'note') {
    colorInput.value = a.color;
  } else if (a && hasColorAndWidth(a) && 'width' in a) {
    colorInput.value = a.color;
    strokeInput.value = String(a.width);
  }
  updateButtons();
}

function deleteSelected(): void {
  const a = findSelected();
  if (!a || !selected) return;
  const done = checkpoint();
  const list = annotsOf(selected.pageId);
  list.splice(list.indexOf(a), 1);
  const pageId = selected.pageId;
  selected = null;
  done();
  drawOverlay(views.get(pageId)!);
}

/** Aplica cor/tamanho/espessura na edição selecionada. */
function applyProps(): void {
  const a = findSelected();
  if (!a || !selected) return;
  const done = checkpoint();
  if (a.kind === 'text') {
    a.color = colorInput.value;
    a.size = clamp(Number(sizeInput.value) || a.size, 4, 200);
    a.font = currentFont();
  } else if (a.kind === 'note') {
    a.color = colorInput.value;
  } else if (hasColorAndWidth(a) && 'width' in a) {
    a.color = colorInput.value;
    a.width = clamp(Number(strokeInput.value) || a.width, 0.5, 48);
  }
  done();
  drawOverlay(views.get(selected.pageId)!);
}

const clamp = (n: number, a: number, b: number) => Math.max(a, Math.min(b, n));

function pdfPoint(view: PageView, e: PointerEvent | MouseEvent): [number, number] {
  const r = view.overlay.getBoundingClientRect();
  const [x, y] = view.viewport.convertToPdfPoint(e.clientX - r.left, e.clientY - r.top) as [number, number];
  return [x, y];
}

function topAnnotAt(view: PageView, x: number, y: number): Annot | null {
  const list = state.annots[view.ref.id] ?? [];
  const tol = 4 / scale;
  for (let i = list.length - 1; i >= 0; i--) if (hitTest(list[i], x, y, tol)) return list[i];
  return null;
}

function nearHandle(a: Annot, x: number, y: number): boolean {
  const h = resizeHandle(a);
  return !!h && Math.hypot(h[0] - x, h[1] - y) <= 10 / scale;
}

function bindOverlay(view: PageView): void {
  const { overlay } = view;
  let gesture: null | {
    done: () => void;
    kind: 'ink' | 'rect' | 'shape' | 'move' | 'resize' | 'erase';
    annot: Annot | null;
    start: [number, number];
    last: [number, number];
    aspect: number;
  } = null;

  const erase = (x: number, y: number) => {
    const hit = topAnnotAt(view, x, y);
    if (!hit) return;
    const list = annotsOf(view.ref.id);
    list.splice(list.indexOf(hit), 1);
    drawOverlay(view);
  };

  overlay.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const [x, y] = pdfPoint(view, e);
    if (tool === 'note') {
      e.preventDefault();
      const hit = topAnnotAt(view, x, y);
      if (hit?.kind === 'note') void editNote(view, hit);
      else void editNote(view, null, x - NOTE_SIZE / 2, y + NOTE_SIZE / 2);
      return;
    }
    if (tool === 'eraser') {
      gesture = { done: checkpoint(), kind: 'erase', annot: null, start: [x, y], last: [x, y], aspect: 0 };
      erase(x, y);
    } else if (tool === 'shape') {
      const annot: ShapeAnnot = {
        id: uid(),
        kind: 'shape',
        shape: shapeInput.value as ShapeKind,
        x1: x,
        y1: y,
        x2: x,
        y2: y,
        color: colorInput.value,
        width: clamp(Number(strokeInput.value) || 2, 0.5, 48),
      };
      const done = checkpoint();
      annotsOf(view.ref.id).push(annot);
      gesture = { done, kind: 'shape', annot, start: [x, y], last: [x, y], aspect: 0 };
    } else if (tool === 'text') {
      e.preventDefault();
      const hit = topAnnotAt(view, x, y);
      if (hit?.kind === 'text') openTextEditor(view, hit);
      else openTextEditor(view, null, e);
      return;
    }
    if (tool === 'edittext') {
      e.preventDefault();
      editOriginalText(view, x, y);
      return;
    }
    if (tool === 'select') {
      const sel = findSelected();
      if (sel && selected?.pageId === view.ref.id && nearHandle(sel, x, y)) {
        const aspect = sel.kind === 'image' ? sel.h / sel.w : 0;
        gesture = { done: checkpoint(), kind: 'resize', annot: sel, start: [x, y], last: [x, y], aspect };
      } else {
        const hit = topAnnotAt(view, x, y);
        select(hit ? { pageId: view.ref.id, annotId: hit.id } : null);
        if (!hit) return;
        gesture = { done: checkpoint(), kind: 'move', annot: hit, start: [x, y], last: [x, y], aspect: 0 };
      }
    } else if (tool === 'ink') {
      const annot: Annot = { id: uid(), kind: 'ink', points: [x, y], color: colorInput.value, width: clamp(Number(strokeInput.value) || 2, 0.5, 48) };
      const done = checkpoint();
      annotsOf(view.ref.id).push(annot);
      gesture = { done, kind: 'ink', annot, start: [x, y], last: [x, y], aspect: 0 };
    } else if (tool === 'highlight' || tool === 'box' || tool === 'whiteout' || tool === 'redact' || tool === 'underline' || tool === 'strike') {
      const annot: Annot = {
        id: uid(),
        kind: 'rect',
        mode: tool,
        x,
        y,
        w: 0,
        h: 0,
        color: tool === 'whiteout' ? '#ffffff' : tool === 'redact' ? '#000000' : colorInput.value,
        width: clamp(Number(strokeInput.value) || 2, 0.5, 48),
      };
      const done = checkpoint();
      annotsOf(view.ref.id).push(annot);
      gesture = { done, kind: 'rect', annot, start: [x, y], last: [x, y], aspect: 0 };
    } else if (tool !== 'eraser' && tool !== 'shape') return;
    e.preventDefault();
    overlay.setPointerCapture(e.pointerId);
    drawOverlay(view);
  });

  overlay.addEventListener('pointermove', (e) => {
    const [x, y] = pdfPoint(view, e);
    if (!gesture) {
      if (tool === 'edittext') {
        const lines = linesReady(view);
        const hit = topAnnotAt(view, x, y);
        const line = lines && !hit ? lineAt(lines, x, y, 1 / scale) : null;
        setHoverLine(line && { pageId: view.ref.id, line });
        overlay.classList.toggle('over-item', !!line || hit?.kind === 'text');
      }
      if (tool === 'select' || tool === 'eraser' || tool === 'note') {
        const sel = findSelected();
        const onHandle = tool === 'select' && !!sel && selected?.pageId === view.ref.id && nearHandle(sel, x, y);
        const hit = topAnnotAt(view, x, y);
        overlay.classList.toggle('over-handle', onHandle);
        overlay.classList.toggle('over-item', !onHandle && !!hit && (tool !== 'note' || hit.kind === 'note'));
        overlay.title = hit?.kind === 'note' ? hit.text : '';
      }
      return;
    }
    const g = gesture;
    const a = g.annot;
    if (g.kind === 'erase' || !a) {
      erase(x, y);
    } else if (g.kind === 'shape' && a.kind === 'shape') {
      a.x2 = x;
      a.y2 = y;
      // Shift: formas "certinhas" (círculo, linha reta a cada 45°).
      if (e.shiftKey) {
        const dx = x - a.x1, dy = y - a.y1;
        if (a.shape === 'line' || a.shape === 'arrow') {
          const ang = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
          const len = Math.hypot(dx, dy);
          a.x2 = a.x1 + len * Math.cos(ang);
          a.y2 = a.y1 + len * Math.sin(ang);
        } else {
          const s = Math.max(Math.abs(dx), Math.abs(dy));
          a.x2 = a.x1 + Math.sign(dx || 1) * s;
          a.y2 = a.y1 + Math.sign(dy || 1) * s;
        }
      }
    } else if (g.kind === 'ink' && a.kind === 'ink') {
      const n = a.points.length;
      if (Math.hypot(x - a.points[n - 2], y - a.points[n - 1]) * scale >= 1.5) a.points.push(x, y);
    } else if (g.kind === 'rect' && a.kind === 'rect') {
      a.x = Math.min(g.start[0], x);
      a.y = Math.min(g.start[1], y);
      a.w = Math.abs(x - g.start[0]);
      a.h = Math.abs(y - g.start[1]);
    } else if (g.kind === 'move') {
      moveAnnot(a, x - g.last[0], y - g.last[1]);
    } else if (g.kind === 'resize') {
      if (a.kind === 'image') {
        const [lx] = toLocal(a, x, y);
        const w = Math.max(8, lx);
        // Mantém o canto de cima à esquerda parado: o canto de baixo desce quando a imagem cresce.
        const dh = w * g.aspect - a.h;
        const r = (a.rot * Math.PI) / 180;
        a.x += dh * Math.sin(r);
        a.y -= dh * Math.cos(r);
        a.w = w;
        a.h = w * g.aspect;
      } else if (a.kind === 'rect') {
        const top = a.y + a.h;
        a.w = Math.max(2, x - a.x);
        a.y = Math.min(y, top - 2);
        a.h = top - a.y;
      } else if (a.kind === 'shape') {
        a.x2 = x;
        a.y2 = y;
      }
    }
    g.last = [x, y];
    drawOverlay(view);
  });

  const end = () => {
    if (!gesture) return;
    const g = gesture;
    gesture = null;
    const a = g.annot;
    const list = annotsOf(view.ref.id);
    if (g.kind === 'rect' && a?.kind === 'rect' && (a.w * scale < 3 || a.h * scale < 3)) {
      list.splice(list.indexOf(a), 1);
    } else if (g.kind === 'shape' && a?.kind === 'shape' && Math.hypot(a.x2 - a.x1, a.y2 - a.y1) * scale < 4) {
      if (a.shape === 'check' || a.shape === 'cross') {
        // Clique simples: ✓/✗ do tamanho do texto, centrado no clique.
        const s = clamp(Number(sizeInput.value) || 14, 6, 96) / 2;
        a.x1 -= s;
        a.y1 -= s;
        a.x2 = a.x1 + 2 * s;
        a.y2 = a.y1 + 2 * s;
      } else list.splice(list.indexOf(a), 1);
    }
    g.done();
    drawOverlay(view);
  };
  overlay.addEventListener('pointerup', end);
  overlay.addEventListener('pointercancel', end);
  overlay.addEventListener('pointerleave', () => hoverLine?.pageId === view.ref.id && setHoverLine(null));

  overlay.addEventListener('dblclick', (e) => {
    if (tool !== 'select') return;
    const [x, y] = pdfPoint(view, e);
    const hit = topAnnotAt(view, x, y);
    if (hit?.kind === 'text') openTextEditor(view, hit);
    else if (hit?.kind === 'note') void editNote(view, hit);
  });
}

// --- Notas adesivas ---------------------------------------------------------

/** Abre a caixa da nota. Sem `note`: cria uma nova em (x, y) = canto de cima à esquerda. */
async function editNote(view: PageView, note: NoteAnnot | null, x = 0, y = 0): Promise<void> {
  const dialog = $<HTMLDialogElement>('note-dialog');
  const input = $<HTMLTextAreaElement>('note-text');
  input.value = note?.text ?? '';
  $<HTMLButtonElement>('note-delete').hidden = !note;
  dialog.returnValue = '';
  dialog.showModal();
  input.focus();
  await new Promise((res) => dialog.addEventListener('close', res, { once: true }));
  const text = input.value.trim();
  const list = annotsOf(view.ref.id);
  const done = checkpoint();
  if (dialog.returnValue === 'delete' && note) list.splice(list.indexOf(note), 1);
  else if (dialog.returnValue === 'ok' && text) {
    if (note) note.text = text;
    else list.push({ id: uid(), kind: 'note', x, y, text, color: colorInput.value });
  }
  done();
  drawOverlay(view);
}

// --- Editor de texto -------------------------------------------------------

/** Texto original sendo reescrito: a capa e o texto novo só entram no documento se algo mudar. */
interface Replace {
  cover: RectAnnot;
  base: TextAnnot;
}

let editor: null | { el: HTMLTextAreaElement; view: PageView; annot: TextAnnot | null; at: [number, number]; replace: Replace | null } = null;

function openTextEditor(view: PageView, annot: TextAnnot | null, e?: PointerEvent, replace: Replace | null = null): void {
  closeTextEditor(true);
  const src = annot ?? replace?.base ?? null;
  const size = src?.size ?? clamp(Number(sizeInput.value) || 14, 4, 200);
  const color = src?.color ?? colorInput.value;
  const px = size * scale;
  let left: number, top: number;
  if (src) {
    const [sx, sy] = view.viewport.convertToViewportPoint(src.x, src.y) as [number, number];
    left = sx;
    top = sy - px * 1.05;
  } else {
    const r = view.overlay.getBoundingClientRect();
    left = e!.clientX - r.left;
    top = e!.clientY - r.top - px * 0.6;
  }
  const el = document.createElement('textarea');
  el.className = 'text-editor';
  el.value = src?.text ?? '';
  el.style.left = `${left}px`;
  el.style.top = `${top}px`;
  el.style.fontSize = `${px}px`;
  el.style.color = color;
  const font = src ? src.font : currentFont();
  ensureFontLoaded(font, () => undefined);
  el.style.fontFamily = fontFamily(font);
  el.style.fontWeight = font?.bold ? 'bold' : '';
  el.style.fontStyle = font?.italic ? 'italic' : '';
  if (replace) el.style.background = replace.cover.color;
  el.spellcheck = false;
  el.setAttribute('aria-label', replace ? 'Texto do PDF (edite e clique fora para aplicar)' : 'Texto a inserir no PDF');
  el.rows = 1;
  const fit = () => {
    el.style.height = 'auto';
    el.style.width = 'auto';
    el.style.height = `${el.scrollHeight + 2}px`;
    el.style.width = `${Math.max(40, el.scrollWidth + px)}px`;
  };
  el.addEventListener('input', fit);
  el.addEventListener('keydown', (ev) => {
    ev.stopPropagation();
    if (ev.key === 'Escape') closeTextEditor(!!annot);
    if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) closeTextEditor(true);
  });
  el.addEventListener('blur', () => setTimeout(() => editor?.el === el && closeTextEditor(true), 0));
  view.el.append(el);
  editor = { el, view, annot, at: [left, top], replace };
  // Esconde o texto original enquanto edita (drawOverlay pula editor.annot e desenha a capa).
  if (src) drawOverlay(view);
  fit();
  requestAnimationFrame(() => {
    el.focus();
    if (replace) el.select();
  });
}

function closeTextEditor(commit: boolean): void {
  if (!editor) return;
  const { el, view, annot, at, replace } = editor;
  editor = null;
  const text = el.value.replace(/\s+$/, '');
  el.remove();
  if (commit) {
    const done = checkpoint();
    const list = annotsOf(view.ref.id);
    if (replace) {
      if (text !== replace.base.text) {
        list.push(replace.cover);
        if (text) list.push({ ...replace.base, text });
      }
    } else if (annot) {
      if (!text) list.splice(list.indexOf(annot), 1);
      else annot.text = text;
    } else if (text) {
      const size = clamp(Number(sizeInput.value) || 14, 4, 200);
      const [x, y] = view.viewport.convertToPdfPoint(at[0], at[1] + size * scale * 1.05) as [number, number];
      const a: TextAnnot = { id: uid(), kind: 'text', x, y, size, color: colorInput.value, text, rot: rotationOf(view.page, view.ref), font: currentFont() };
      list.push(a);
    }
    done();
  }
  drawOverlay(view);
}

// --- Editar o texto original ----------------------------------------------

let hoverLine: { pageId: string; line: TextLine } | null = null;

function setHoverLine(next: typeof hoverLine): void {
  if (next?.line === hoverLine?.line) return;
  const prev = hoverLine?.pageId;
  hoverLine = next;
  if (prev && views.get(prev)) drawOverlay(views.get(prev)!);
  if (next && next.pageId !== prev && views.get(next.pageId)) drawOverlay(views.get(next.pageId)!);
}

/** Linhas da página, se já lidas; senão começa a ler e devolve null. */
function linesReady(view: PageView): TextLine[] | null {
  const v = lineCache.get(pageKey(view.ref));
  if (Array.isArray(v)) return v;
  if (!v) void linesOf(view);
  return null;
}

async function linesOf(view: PageView): Promise<TextLine[]> {
  const key = pageKey(view.ref);
  let v = lineCache.get(key);
  if (!v) {
    v = textLinesOf(view.page).catch((err) => {
      console.warn('Não consegui ler o texto desta página', err);
      return [];
    });
    lineCache.set(key, v);
    v.then((lines) => lineCache.set(key, lines));
  }
  return v;
}

async function editOriginalText(view: PageView, x: number, y: number): Promise<void> {
  closeTextEditor(true);
  const hit = topAnnotAt(view, x, y);
  if (hit?.kind === 'text') return openTextEditor(view, hit);
  // Uma linha já apagada (coberta) não volta a ser editável; Ctrl+Z desfaz.
  if (hit?.kind === 'rect' && (hit.mode === 'whiteout' || hit.mode === 'redact')) return;
  const line = lineAt(await linesOf(view), x, y, 1 / scale);
  if (!line) {
    const lines = await linesOf(view);
    toast(
      lines.length
        ? 'Clique em cima de uma linha de texto.'
        : 'Esta página não tem texto editável (deve ser escaneada). Use "Mais › Reconhecer texto (OCR)" antes.'
    );
    return;
  }
  setHoverLine(null);
  const cover = lineCover(line);
  // Cores lidas do desenho da página, em pixels do canvas.
  const k = view.canvas.width / view.viewport.width;
  const corners = lineCorners(line).map(([px, py]) => view.viewport.convertToViewportPoint(px, py) as [number, number]);
  const xs = corners.map((c) => c[0] * k), ys = corners.map((c) => c[1] * k);
  const { bg, fg } = sampleColors(view.canvas, { x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) });
  const replace: Replace = {
    cover: { id: uid(), kind: 'rect', mode: 'whiteout', ...cover, color: bg, width: 0 },
    base: {
      id: uid(),
      kind: 'text',
      x: line.x,
      y: line.y,
      size: Math.round(line.size * 10) / 10,
      color: fg,
      text: line.text,
      rot: Math.round(line.rot * 100) / 100,
      font: line.font,
    },
  };
  openTextEditor(view, null, undefined, replace);
}

// --- Imagens e assinatura --------------------------------------------------

function currentView(): PageView | null {
  return (currentPageId && views.get(currentPageId)) || views.values().next().value || null;
}

async function loadImage(src: string): Promise<HTMLImageElement> {
  const img = new Image();
  img.src = src;
  await img.decode();
  return img;
}

/** Converte para PNG/JPEG (o que o PDF aceita) e reduz fotos enormes. */
async function prepareImage(file: File): Promise<{ src: string; w: number; h: number }> {
  const url = URL.createObjectURL(file);
  try {
    const img = await loadImage(url);
    const max = 2400;
    const k = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
    const keep = k === 1 && (file.type === 'image/png' || file.type === 'image/jpeg');
    if (keep) {
      const src = await new Promise<string>((res) => {
        const r = new FileReader();
        r.onload = () => res(r.result as string);
        r.readAsDataURL(file);
      });
      return { src, w: img.naturalWidth, h: img.naturalHeight };
    }
    const c = document.createElement('canvas');
    c.width = Math.round(img.naturalWidth * k);
    c.height = Math.round(img.naturalHeight * k);
    c.getContext('2d')!.drawImage(img, 0, 0, c.width, c.height);
    const jpeg = file.type === 'image/jpeg';
    return { src: c.toDataURL(jpeg ? 'image/jpeg' : 'image/png', 0.9), w: c.width, h: c.height };
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Centro da parte visível da página, em pontos do PDF. */
function visibleCenter(view: PageView): [number, number] {
  const pr = view.el.getBoundingClientRect();
  const vr = viewer.getBoundingClientRect();
  const cx = clamp((Math.max(pr.left, vr.left) + Math.min(pr.right, vr.right)) / 2 - pr.left, 0, pr.width);
  const cy = clamp((Math.max(pr.top, vr.top) + Math.min(pr.bottom, vr.bottom)) / 2 - pr.top, 0, pr.height);
  return view.viewport.convertToPdfPoint(cx, cy) as [number, number];
}

function insertImage(src: string, iw: number, ih: number, widthRatio: number): void {
  const view = currentView();
  if (!view) return;
  const rot = rotationOf(view.page, view.ref);
  const [px, py] = visibleCenter(view);
  const w = (view.viewport.width / scale) * widthRatio;
  const h = (w * ih) / iw;
  const r = (rot * Math.PI) / 180;
  const a: ImageAnnot = {
    id: uid(),
    kind: 'image',
    x: px - ((w / 2) * Math.cos(r) - (h / 2) * Math.sin(r)),
    y: py - ((w / 2) * Math.sin(r) + (h / 2) * Math.cos(r)),
    w,
    h,
    rot,
    src,
  };
  const done = checkpoint();
  annotsOf(view.ref.id).push(a);
  done();
  setTool('select');
  select({ pageId: view.ref.id, annotId: a.id });
  toast('Arraste para posicionar. A bolinha no canto muda o tamanho.');
}

function setupSignaturePad(): void {
  const dialog = $<HTMLDialogElement>('sign-dialog');
  const pad = $<HTMLCanvasElement>('sign-pad');
  const ctx = pad.getContext('2d')!;
  let drawing = false;
  let empty = true;
  const pos = (e: PointerEvent): [number, number] => {
    const r = pad.getBoundingClientRect();
    return [((e.clientX - r.left) * pad.width) / r.width, ((e.clientY - r.top) * pad.height) / r.height];
  };
  const reset = () => {
    ctx.clearRect(0, 0, pad.width, pad.height);
    empty = true;
  };
  pad.addEventListener('pointerdown', (e) => {
    drawing = true;
    empty = false;
    pad.setPointerCapture(e.pointerId);
    const [x, y] = pos(e);
    ctx.strokeStyle = '#1a2a6c';
    ctx.lineWidth = 3.2;
    ctx.lineCap = ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(x + 0.01, y);
    ctx.stroke();
  });
  pad.addEventListener('pointermove', (e) => {
    if (!drawing) return;
    const [x, y] = pos(e);
    ctx.lineTo(x, y);
    ctx.stroke();
  });
  pad.addEventListener('pointerup', () => (drawing = false));
  $('sign-clear').addEventListener('click', reset);
  $('btn-sign').addEventListener('click', () => {
    if (!state.pages.length) return toast('Abra um PDF primeiro.');
    reset();
    renderSaved();
    dialog.showModal();
  });
  dialog.addEventListener('close', async () => {
    if (dialog.returnValue !== 'ok' || empty) return;
    const trimmed = trimCanvas(pad);
    if (!trimmed) return;
    const src = trimmed.toDataURL('image/png');
    if ($<HTMLInputElement>('sign-keep').checked) saveSignatures([src, ...savedSignatures().filter((s) => s !== src)]);
    insertImage(src, trimmed.width, trimmed.height, 0.3);
  });

  // Assinaturas guardadas neste aparelho (localStorage): um clique e ela entra na página.
  const list = $('sign-saved');
  const renderSaved = () => {
    const saved = savedSignatures();
    list.hidden = !saved.length;
    list.replaceChildren(
      ...saved.map((src, i) => {
        const item = document.createElement('div');
        item.className = 'saved-sign';
        const use = document.createElement('button');
        use.type = 'button';
        use.title = 'Usar esta assinatura';
        const img = document.createElement('img');
        img.src = src;
        img.alt = `Assinatura guardada ${i + 1}`;
        use.append(img);
        use.addEventListener('click', async () => {
          dialog.close('saved');
          const im = await loadImage(src);
          insertImage(src, im.naturalWidth, im.naturalHeight, 0.3);
        });
        const del = document.createElement('button');
        del.type = 'button';
        del.className = 'del';
        del.textContent = '✕';
        del.title = 'Esquecer esta assinatura';
        del.setAttribute('aria-label', 'Esquecer esta assinatura');
        del.addEventListener('click', () => {
          saveSignatures(savedSignatures().filter((s) => s !== src));
          renderSaved();
        });
        item.append(use, del);
        return item;
      })
    );
  };
}

const SIGN_KEY = 'pdfzin:assinaturas';

function savedSignatures(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(SIGN_KEY) ?? '[]');
    return Array.isArray(v) ? v.filter((s) => typeof s === 'string') : [];
  } catch {
    return [];
  }
}

function saveSignatures(list: string[]): void {
  try {
    localStorage.setItem(SIGN_KEY, JSON.stringify(list.slice(0, 6)));
  } catch {
    toast('Não deu para guardar a assinatura neste navegador.', true);
  }
}

/** Carimbo com a data de hoje (dd/mm/aaaa), no centro da parte visível da página. */
function insertDate(): void {
  const view = currentView();
  if (!view) return;
  const size = clamp(Number(sizeInput.value) || 14, 4, 200);
  const text = new Date().toLocaleDateString('pt-BR');
  const rot = rotationOf(view.page, view.ref);
  const [px, py] = visibleCenter(view);
  const w = text.length * size * 0.55;
  const r = (rot * Math.PI) / 180;
  const a: TextAnnot = {
    id: uid(),
    kind: 'text',
    x: px - (w / 2) * Math.cos(r) + (size / 3) * Math.sin(r),
    y: py - (w / 2) * Math.sin(r) - (size / 3) * Math.cos(r),
    size,
    color: colorInput.value,
    text,
    rot,
    font: currentFont(),
  };
  const done = checkpoint();
  annotsOf(view.ref.id).push(a);
  done();
  setTool('select');
  select({ pageId: view.ref.id, annotId: a.id });
  toast('Data inserida. Arraste para posicionar; dois cliques para editar.');
}

/** Recorta as bordas transparentes da assinatura. */
function trimCanvas(c: HTMLCanvasElement): HTMLCanvasElement | null {
  const { data, width, height } = c.getContext('2d')!.getImageData(0, 0, c.width, c.height);
  let x0 = width, y0 = height, x1 = -1, y1 = -1;
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++)
      if (data[(y * width + x) * 4 + 3] > 8) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
  if (x1 < 0) return null;
  const pad = 6;
  x0 = Math.max(0, x0 - pad);
  y0 = Math.max(0, y0 - pad);
  x1 = Math.min(width - 1, x1 + pad);
  y1 = Math.min(height - 1, y1 + pad);
  const out = document.createElement('canvas');
  out.width = x1 - x0 + 1;
  out.height = y1 - y0 + 1;
  out.getContext('2d')!.drawImage(c, x0, y0, out.width, out.height, 0, 0, out.width, out.height);
  return out;
}

// ---------------------------------------------------------------------------
// Busca
// ---------------------------------------------------------------------------

let searchQuery = '';
let matches: string[] = [];
let matchIndex = -1;

async function pageText(ref: PageRef): Promise<string> {
  const key = pageKey(ref);
  let t = textCache.get(key);
  if (t === undefined) {
    const page = await getPage(ref);
    const content = await page.getTextContent();
    t = normalize(content.items.map((it) => ('str' in it ? it.str + (it.hasEOL ? ' ' : '') : '')).join(''));
    textCache.set(key, t);
  }
  return t;
}

async function runSearch(): Promise<void> {
  const q = normalize(searchInput.value.trim());
  searchQuery = q;
  matches = [];
  matchIndex = -1;
  if (q) {
    for (const ref of state.pages) {
      if ((await pageText(ref)).includes(q)) matches.push(ref.id);
      if (searchQuery !== q) return;
    }
  }
  const curIdx = state.pages.findIndex((p) => p.id === currentPageId);
  matchIndex = matches.findIndex((id) => state.pages.findIndex((p) => p.id === id) >= curIdx);
  if (matchIndex < 0 && matches.length) matchIndex = 0;
  showMatch();
}

function showMatch(): void {
  const info = $('search-info');
  $<HTMLButtonElement>('search-prev').disabled = matches.length < 2;
  $<HTMLButtonElement>('search-next').disabled = matches.length < 2;
  if (!searchQuery) info.textContent = '';
  else if (!matches.length) info.textContent = 'nada';
  else info.textContent = `pág. ${matchIndex + 1}/${matches.length}`;
  info.title = matches.length ? `Encontrado em ${matches.length} página(s)` : '';
  if (matches.length) scrollToPage(matches[matchIndex]);
  views.forEach(applySearchHighlight);
}

function stepMatch(d: number): void {
  if (!matches.length) return;
  matchIndex = (matchIndex + d + matches.length) % matches.length;
  showMatch();
}

function clearSearch(): void {
  searchInput.value = '';
  searchQuery = '';
  matches = [];
  matchIndex = -1;
  $('search-info').textContent = '';
}

function applySearchHighlight(view: PageView): void {
  const current = matches[matchIndex] === view.ref.id;
  for (const div of view.textDivs) {
    const hit = !!searchQuery && normalize(div.textContent ?? '').includes(searchQuery);
    div.classList.toggle('match', hit);
    div.classList.toggle('current', hit && current);
  }
}

// ---------------------------------------------------------------------------
// Salvar
// ---------------------------------------------------------------------------

type Compression = 'none' | 'images' | 'max';

interface MakeOptions extends Omit<BuildOptions, 'raster' | 'ocr' | 'compressImages'> {
  compression?: Compression;
}

const baseName = () => (sources[0]?.name ?? 'documento').replace(/\.pdf$/i, '');

/**
 * Gera o PDF de um conjunto de páginas. Páginas com tarja (ou todas, na compressão máxima)
 * vão como imagem, para o que está embaixo sumir de verdade.
 */
async function makePdf(doc: DocState, opts: MakeOptions = {}, progress?: (msg: string) => void): Promise<Uint8Array> {
  const raster = new Map<string, RasterPage>();
  const toRaster = doc.pages.filter((ref) => opts.compression === 'max' || doc.annots[ref.id]?.some(isRedact));
  for (const [i, ref] of toRaster.entries()) {
    progress?.(`preparando página ${i + 1}/${toRaster.length}…`);
    const redacts = (doc.annots[ref.id] ?? []).filter(isRedact);
    raster.set(ref.id, await rasterize(ref, redacts, opts.compression === 'max' ? 110 : 200, opts.compression === 'max' ? 0.6 : 0.88));
  }
  progress?.('montando o PDF…');
  return buildPdf(
    sources.map((s) => ({ bytes: s.bytes, password: s.password })),
    doc,
    {
      ...opts,
      raster,
      compressImages: opts.compression === 'images',
      ocr: (ref) => {
        const lines = ocrCache.get(pageKey(ref));
        if (!lines) return undefined;
        // Nada do texto reconhecido embaixo de uma tarja vai para o arquivo.
        const redacts = (doc.annots[ref.id] ?? []).filter(isRedact);
        return redacts.length ? lines.filter((l) => !redacts.some((r) => overlaps(lineCorners(l), r))) : lines;
      },
    }
  );
}

const isRedact = (a: Annot): a is RectAnnot => a.kind === 'rect' && a.mode === 'redact';

function overlaps(corners: [number, number][], r: RectAnnot): boolean {
  const xs = corners.map((c) => c[0]), ys = corners.map((c) => c[1]);
  return Math.max(...xs) > r.x && Math.min(...xs) < r.x + r.w && Math.max(...ys) > r.y && Math.min(...ys) < r.y + r.h;
}

/** Página como imagem (sem giro: o giro vai na página nova), com as tarjas pintadas de preto. */
async function rasterize(ref: PageRef, redacts: RectAnnot[], dpi: number, quality: number): Promise<RasterPage> {
  const page = await getPage(ref);
  const vp1 = page.getViewport({ scale: 1, rotation: 0 });
  const k = Math.min(dpi / 72, Math.sqrt(20_000_000 / (vp1.width * vp1.height)));
  const viewport = page.getViewport({ scale: k, rotation: 0 });
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.ceil(viewport.height);
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvas, viewport, annotationMode: pdfjs.AnnotationMode.ENABLE_STORAGE }).promise;
  ctx.setTransform(...(viewport.transform as [number, number, number, number, number, number]));
  ctx.fillStyle = '#000';
  for (const r of redacts) ctx.fillRect(r.x, r.y, r.w, r.h);
  const [x0, y0, x1, y1] = page.view;
  return { bytes: await canvasBytes(canvas, 'image/jpeg', quality), jpeg: true, box: [x0, y0, x1, y1], baseRot: page.rotate };
}

function saveError(err: unknown): void {
  console.error(err);
  toast(
    err instanceof EncryptedPdfError
      ? 'Não consegui abrir a proteção deste PDF para salvar. Tente abrir de novo informando a senha.'
      : 'Não consegui gerar o PDF. Veja o console para detalhes.',
    true
  );
}

/** "Baixar PDF": abre as opções (compressão, senha, marca d'água, selo). */
function openSaveDialog(): void {
  if (!state.pages.length) return;
  closeTextEditor(true);
  const dialog = $<HTMLDialogElement>('save-dialog');
  $<HTMLInputElement>('save-name').value = `${baseName()}-editado`;
  $<HTMLInputElement>('save-password').value = '';
  $<HTMLInputElement>('save-password-2').value = '';
  $<HTMLInputElement>('wm-text').value = state.watermark?.text ?? '';
  $<HTMLInputElement>('wm-opacity').value = String(Math.round((state.watermark?.opacity ?? 0.18) * 100));
  $<HTMLInputElement>('wm-color').value = state.watermark?.color ?? '#808080';
  dialog.returnValue = '';
  dialog.showModal();
}

/** Marca d'água como está no formulário (aparece na tela enquanto digita). */
function watermarkFromForm(): DocState['watermark'] {
  const text = $<HTMLInputElement>('wm-text').value.trim();
  if (!text) return null;
  return {
    text,
    size: clamp(Math.round(620 / Math.max(6, text.length)), 24, 96),
    color: $<HTMLInputElement>('wm-color').value,
    opacity: clamp(Number($<HTMLInputElement>('wm-opacity').value) / 100, 0.05, 1),
  };
}

let wmBefore: string | null = null;

function previewWatermark(): void {
  if (wmBefore === null) wmBefore = JSON.stringify(state.watermark ?? null);
  state.watermark = watermarkFromForm();
  views.forEach(drawOverlay);
}

async function finishSave(): Promise<void> {
  const dialog = $<HTMLDialogElement>('save-dialog');
  const wm = state.watermark ?? null;
  // Volta ao que era antes da prévia e grava a marca d'água com desfazer.
  if (wmBefore !== null) {
    state.watermark = JSON.parse(wmBefore);
    wmBefore = null;
    if (dialog.returnValue === 'ok' && JSON.stringify(wm) !== JSON.stringify(state.watermark ?? null)) {
      const done = checkpoint();
      state.watermark = wm;
      done();
    }
    views.forEach(drawOverlay);
  }
  if (dialog.returnValue !== 'ok') return;
  const password = $<HTMLInputElement>('save-password').value;
  const name = ($<HTMLInputElement>('save-name').value.trim() || `${baseName()}-editado`).replace(/\.pdf$/i, '');
  const btn = $<HTMLButtonElement>('btn-save');
  btn.disabled = true;
  btn.textContent = 'Gerando…';
  try {
    const compression = $<HTMLSelectElement>('save-compress').value as Compression;
    const bytes = await makePdf(
      state,
      { title: baseName(), compression, password: password || undefined, badge: $<HTMLInputElement>('save-badge').checked },
      (msg) => toast(`Gerando: ${msg}`)
    );
    download(bytes, `${name}.pdf`);
    dirty = false;
    const before = sources.reduce((n, s) => n + s.bytes.length, 0);
    toast(compression !== 'none' ? `PDF baixado (${fmtSize(bytes.length)}; antes ${fmtSize(before)}).` : 'PDF baixado.');
  } catch (err) {
    saveError(err);
  } finally {
    btn.textContent = 'Baixar PDF';
    updateButtons();
  }
}

const fmtSize = (n: number) => (n > 1e6 ? `${(n / 1e6).toFixed(1).replace('.', ',')} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`);

function setupSaveDialog(): void {
  const dialog = $<HTMLDialogElement>('save-dialog');
  for (const id of ['wm-text', 'wm-opacity', 'wm-color']) $(id).addEventListener('input', previewWatermark);
  dialog.addEventListener('close', () => void finishSave());
  $('save-ok').addEventListener('click', (e) => {
    const p1 = $<HTMLInputElement>('save-password').value;
    if (p1 !== $<HTMLInputElement>('save-password-2').value) {
      e.preventDefault();
      toast('As duas senhas não batem.', true);
    }
  });
}

// ---------------------------------------------------------------------------
// Extrair, dividir e exportar
// ---------------------------------------------------------------------------

/** Pedaço do documento com as páginas escolhidas (as edições vão junto). */
function subState(indexes: number[]): DocState {
  const pages = indexes.map((i) => state.pages[i]);
  const annots: DocState['annots'] = {};
  for (const p of pages) if (state.annots[p.id]) annots[p.id] = state.annots[p.id];
  return { pages, annots, forms: state.forms, watermark: state.watermark };
}

function openPagesDialog(): void {
  const cur = state.pages.findIndex((p) => p.id === currentPageId);
  $<HTMLInputElement>('pages-range').value = String(cur + 1);
  $('pages-total').textContent = `de ${state.pages.length}`;
  const dialog = $<HTMLDialogElement>('pages-dialog');
  dialog.returnValue = '';
  dialog.showModal();
}

async function runPagesDialog(): Promise<void> {
  const dialog = $<HTMLDialogElement>('pages-dialog');
  if (dialog.returnValue !== 'ok') return;
  const idx = parseRanges($<HTMLInputElement>('pages-range').value, state.pages.length);
  if (!idx) return toast('Não entendi as páginas. Exemplos: 1-3, 5, 8-', true);
  const mode = (document.querySelector('input[name="pages-mode"]:checked') as HTMLInputElement).value;
  const every = clamp(Math.round(Number($<HTMLInputElement>('pages-every').value) || 1), 1, 9999);
  const name = baseName();
  try {
    if (mode === 'extract') {
      download(await makePdf(subState(idx), { title: name }), `${name}-paginas.pdf`);
      return toast('PDF com as páginas escolhidas baixado.');
    }
    const groups: number[][] = [];
    for (let i = 0; i < idx.length; i += mode === 'each' ? 1 : every) groups.push(idx.slice(i, i + (mode === 'each' ? 1 : every)));
    const files: { name: string; data: Uint8Array }[] = [];
    for (const [g, group] of groups.entries()) {
      toast(`Dividindo: parte ${g + 1} de ${groups.length}…`);
      const label = group.length === 1 ? `${group[0] + 1}` : `${group[0] + 1}-${group[group.length - 1] + 1}`;
      files.push({ name: `${name}-p${label}.pdf`, data: await makePdf(subState(group), { title: `${name} (${label})` }) });
    }
    if (files.length === 1) download(files[0].data, files[0].name);
    else download(zip(files), `${name}-dividido.zip`, 'application/zip');
    toast(files.length > 1 ? `${files.length} PDFs baixados num .zip.` : 'PDF baixado.');
  } catch (err) {
    saveError(err);
  }
}

function openExportDialog(): void {
  $<HTMLInputElement>('export-range').value = '';
  const dialog = $<HTMLDialogElement>('export-dialog');
  dialog.returnValue = '';
  dialog.showModal();
}

/** Páginas como PNG/JPG, com as edições desenhadas por cima. */
async function runExportDialog(): Promise<void> {
  const dialog = $<HTMLDialogElement>('export-dialog');
  if (dialog.returnValue !== 'ok') return;
  const idx = parseRanges($<HTMLInputElement>('export-range').value, state.pages.length);
  if (!idx) return toast('Não entendi as páginas. Exemplos: 1-3, 5, 8-', true);
  const jpeg = $<HTMLSelectElement>('export-format').value === 'jpg';
  const dpi = Number($<HTMLSelectElement>('export-dpi').value) || 150;
  const name = baseName();
  const files: { name: string; data: Uint8Array }[] = [];
  try {
    for (const [n, i] of idx.entries()) {
      toast(`Exportando página ${n + 1} de ${idx.length}…`);
      const ref = state.pages[i];
      const page = await getPage(ref);
      const rotation = rotationOf(page, ref);
      const vp1 = page.getViewport({ scale: 1, rotation });
      const k = Math.min(dpi / 72, Math.sqrt(30_000_000 / (vp1.width * vp1.height)));
      const viewport = page.getViewport({ scale: k, rotation });
      const canvas = document.createElement('canvas');
      canvas.width = Math.ceil(viewport.width);
      canvas.height = Math.ceil(viewport.height);
      const ctx = canvas.getContext('2d')!;
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvas, viewport, annotationMode: pdfjs.AnnotationMode.ENABLE_STORAGE }).promise;
      ctx.setTransform(...(viewport.transform as [number, number, number, number, number, number]));
      const annots = state.annots[ref.id] ?? [];
      await waitImages(annots);
      drawAnnots(ctx, annots, () => undefined);
      if (state.watermark?.text) drawWatermark(ctx, state.watermark, page.view, rotation);
      files.push({ name: `${name}-p${i + 1}.${jpeg ? 'jpg' : 'png'}`, data: await canvasBytes(canvas, jpeg ? 'image/jpeg' : 'image/png', 0.9) });
    }
    if (files.length === 1) download(files[0].data, files[0].name, jpeg ? 'image/jpeg' : 'image/png');
    else download(zip(files), `${name}-imagens.zip`, 'application/zip');
    toast(files.length > 1 ? `${files.length} imagens baixadas num .zip.` : 'Imagem baixada.');
  } catch (err) {
    console.error(err);
    toast('Não consegui exportar as imagens.', true);
  }
}

/** Garante que imagens e fontes das edições já carregaram antes de desenhar fora da tela. */
async function waitImages(annots: Annot[]): Promise<void> {
  await Promise.all(annots.filter((a): a is ImageAnnot => a.kind === 'image').map((a) => loadImage(a.src).catch(() => undefined)));
  for (const a of annots) if (a.kind === 'text') ensureFontLoaded(a.font, () => undefined);
  await document.fonts.ready;
}

// ---------------------------------------------------------------------------
// OCR
// ---------------------------------------------------------------------------

let ocrRunning = false;

/** Reconhece o texto das páginas sem texto (escaneadas). Depois disso, busca e "Editar texto" funcionam nelas. */
async function runOcr(): Promise<void> {
  if (ocrRunning) return;
  ocrRunning = true;
  const btn = $<HTMLButtonElement>('m-ocr');
  btn.disabled = true;
  let done = 0, skipped = 0, found = 0;
  try {
    const refs = state.pages.filter((r, i, all) => all.findIndex((o) => pageKey(o) === pageKey(r)) === i);
    for (const [n, ref] of refs.entries()) {
      const key = pageKey(ref);
      if (ocrCache.has(key)) continue;
      const page = await getPage(ref);
      const native = await textLinesOf(page).catch(() => []);
      if (native.filter((l) => l.text.trim()).length > 2) {
        skipped++;
        continue;
      }
      const lines = await ocrPage(page, rotationOf(page, ref), (msg) => toast(`OCR, página ${n + 1} de ${refs.length}: ${msg}`));
      ocrCache.set(key, lines);
      lineCache.set(key, lines);
      textCache.set(key, normalize(lines.map((l) => l.text).join(' ')));
      found += lines.length;
      done++;
    }
    if (!done && skipped) toast('As páginas já têm texto: não precisa de OCR.');
    else toast(`OCR pronto: ${found} linhas reconhecidas em ${done} página(s). Agora dá para buscar e editar o texto.`);
    if (searchQuery) void runSearch();
  } catch (err) {
    console.error(err);
    toast('O OCR falhou. Verifique a conexão na primeira vez (ele baixa o modelo de português, ~11 MB).', true);
  } finally {
    ocrRunning = false;
    updateButtons();
  }
}

// ---------------------------------------------------------------------------
// Formulários
// ---------------------------------------------------------------------------

const formKey = (src: number, name: string) => `${src}:${name}`;

/** Passa os valores do estado para o PDF.js, que desenha os campos preenchidos. */
function syncFormStorage(): void {
  sources.forEach((s, src) => {
    for (const w of s.fields) {
      const v = state.forms?.[formKey(src, w.name)];
      if (v === undefined) {
        s.doc.annotationStorage.setValue(w.id, { value: w.type === 'checkbox' || w.type === 'radiobutton' ? defaultChecked(w) : w.value ?? '' });
        continue;
      }
      if (w.type === 'checkbox') s.doc.annotationStorage.setValue(w.id, { value: !!v });
      else if (w.type === 'radiobutton') s.doc.annotationStorage.setValue(w.id, { value: v === w.exportValues });
      else s.doc.annotationStorage.setValue(w.id, { value: String(v) });
    }
  });
}

function defaultChecked(w: FieldWidget): boolean {
  if (w.type === 'radiobutton') return w.value === w.exportValues;
  return !!w.value && w.value !== 'Off';
}

function openFormsDialog(): void {
  const body = $('forms-body');
  body.replaceChildren();
  let count = 0;
  sources.forEach((s, src) => {
    if (!s.fields.length || !state.pages.some((p) => p.src === src)) return;
    const seen = new Set<string>();
    for (const w of s.fields) {
      if (seen.has(w.name) || w.editable === false) continue;
      seen.add(w.name);
      const key = formKey(src, w.name);
      const cur = state.forms?.[key];
      const label = document.createElement('label');
      label.className = 'form-field';
      const title = document.createElement('span');
      title.textContent = `${w.name}${sources.length > 1 ? ` (${s.name})` : ''} · pág. ${w.page + 1}`;
      let input: HTMLInputElement | HTMLSelectElement;
      if (w.type === 'checkbox') {
        input = document.createElement('input');
        input.type = 'checkbox';
        input.checked = cur === undefined ? defaultChecked(w) : !!cur;
        label.classList.add('check');
      } else if (w.type === 'radiobutton' || w.type === 'combobox' || w.type === 'listbox') {
        input = document.createElement('select');
        const opts =
          w.type === 'radiobutton'
            ? s.fields.filter((o) => o.name === w.name).map((o) => ({ exportValue: o.exportValues ?? '', displayValue: o.exportValues ?? '' }))
            : w.items ?? [];
        const current = cur ?? (w.type === 'radiobutton' ? s.fields.find((o) => o.name === w.name && defaultChecked(o))?.exportValues : w.value) ?? '';
        input.append(new Option('—', ''), ...opts.map((o) => new Option(o.displayValue, o.exportValue, false, o.exportValue === current)));
      } else {
        input = document.createElement('input');
        input.type = 'text';
        input.value = String(cur ?? w.value ?? '');
      }
      input.dataset.key = key;
      input.dataset.type = w.type;
      label.append(title, input);
      body.append(label);
      count++;
    }
  });
  if (!count) return toast('Este PDF não tem campos para preencher.');
  const dialog = $<HTMLDialogElement>('forms-dialog');
  dialog.returnValue = '';
  dialog.showModal();
}

async function applyFormsDialog(): Promise<void> {
  if ($<HTMLDialogElement>('forms-dialog').returnValue !== 'ok') return;
  const done = checkpoint();
  const forms = { ...(state.forms ?? {}) };
  $('forms-body')
    .querySelectorAll<HTMLInputElement | HTMLSelectElement>('[data-key]')
    .forEach((el) => {
      forms[el.dataset.key!] = el instanceof HTMLInputElement && el.type === 'checkbox' ? el.checked : el.value;
    });
  state.forms = forms;
  done();
  syncFormStorage();
  await rebuild(true);
  toast('Formulário preenchido. No PDF baixado os campos ficam gravados na página.');
}

// ---------------------------------------------------------------------------
// Eventos
// ---------------------------------------------------------------------------

const filePdf = $<HTMLInputElement>('file-pdf');
const fileMerge = $<HTMLInputElement>('file-merge');
const fileImage = $<HTMLInputElement>('file-image');

$('btn-open').addEventListener('click', () => filePdf.click());
$('btn-open-2').addEventListener('click', () => filePdf.click());
$('btn-sample').addEventListener('click', async () => {
  await openBytes(await samplePdf(), 'exemplo-pdfzin.pdf');
});
filePdf.addEventListener('change', () => {
  const f = filePdf.files?.[0];
  filePdf.value = '';
  if (f) openFile(f);
});
$('btn-merge').addEventListener('click', () => fileMerge.click());
fileMerge.addEventListener('change', () => {
  if (fileMerge.files?.length) mergeFiles(fileMerge.files).finally(() => (fileMerge.value = ''));
});
$('btn-blank').addEventListener('click', () => insertBlank());
$('btn-image').addEventListener('click', () => {
  if (!state.pages.length) return toast('Abra um PDF primeiro.');
  fileImage.click();
});
fileImage.addEventListener('change', async () => {
  const f = fileImage.files?.[0];
  fileImage.value = '';
  if (!f) return;
  try {
    const { src, w, h } = await prepareImage(f);
    insertImage(src, w, h, 0.4);
  } catch {
    toast('Não consegui ler essa imagem.', true);
  }
});
$('btn-save').addEventListener('click', openSaveDialog);
$('btn-date').addEventListener('click', insertDate);

// Menu "Mais".
const menu = $('more-menu');
const closeMenu = () => {
  menu.hidden = true;
  $('btn-more').setAttribute('aria-expanded', 'false');
};
$('btn-more').addEventListener('click', (e) => {
  e.stopPropagation();
  menu.hidden = !menu.hidden;
  $('btn-more').setAttribute('aria-expanded', String(!menu.hidden));
  // A barra rola na horizontal e cortaria o menu: ele fica fixo na tela, embaixo do botão.
  const r = $('btn-more').getBoundingClientRect();
  menu.style.top = `${r.bottom + 4}px`;
  menu.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - menu.offsetWidth - 8))}px`;
});
document.addEventListener('click', (e) => {
  if (!menu.hidden && !menu.contains(e.target as Node)) closeMenu();
});
const menuAction = (id: string, fn: () => void) =>
  $(id).addEventListener('click', () => {
    closeMenu();
    fn();
  });
const fileImages = $<HTMLInputElement>('file-images');
menuAction('m-extract', openPagesDialog);
menuAction('m-export', openExportDialog);
menuAction('m-images', () => fileImages.click());
menuAction('m-ocr', () => void runOcr());
menuAction('m-forms', openFormsDialog);
fileImages.addEventListener('change', () => {
  const files = Array.from(fileImages.files ?? []);
  fileImages.value = '';
  if (!files.length) return;
  if (!state.pages.length) void openImages(files);
  else void openImages(files, true);
});
$('pages-dialog').addEventListener('close', () => void runPagesDialog());
$('export-dialog').addEventListener('close', () => void runExportDialog());
$('forms-dialog').addEventListener('close', () => void applyFormsDialog());
const syncEvery = () => {
  const mode = (document.querySelector('input[name="pages-mode"]:checked') as HTMLInputElement | null)?.value;
  $<HTMLInputElement>('pages-every').disabled = mode !== 'every';
};
document.querySelectorAll('input[name="pages-mode"]').forEach((el) => el.addEventListener('change', syncEvery));
syncEvery();
setupSaveDialog();

$('btn-undo').addEventListener('click', undo);
$('btn-redo').addEventListener('click', redo);
$('btn-delete').addEventListener('click', deleteSelected);
$('zoom-in').addEventListener('click', () => setScale(scale * 1.2));
$('zoom-out').addEventListener('click', () => setScale(scale / 1.2));
$('zoom-label').addEventListener('click', async () => setScale(await fitWidthScale()));
$('btn-sidebar').addEventListener('click', () => $('sidebar').classList.toggle('closed'));
document.querySelectorAll<HTMLButtonElement>('.tool').forEach((b) => b.addEventListener('click', () => setTool(b.dataset.tool as Tool)));
[colorInput, sizeInput, strokeInput, fontInput, boldInput, italicInput].forEach((el) => el.addEventListener('change', applyProps));
// Fonte nova: carrega antes, para a prévia já sair com ela; o editor aberto acompanha.
[fontInput, boldInput, italicInput].forEach((el) =>
  el.addEventListener('change', () => {
    const f = currentFont();
    const redraw = () => views.forEach((v) => v.rendered && drawOverlay(v));
    ensureFontLoaded(f, redraw);
    if (editor) {
      editor.el.style.fontFamily = fontFamily(f);
      editor.el.style.fontWeight = f.bold ? '700' : '400';
      editor.el.style.fontStyle = f.italic ? 'italic' : 'normal';
    }
  })
);

let searchTimer = 0;
searchInput.addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = window.setTimeout(runSearch, 250);
});
searchInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    if (normalize(searchInput.value.trim()) !== searchQuery) runSearch();
    else stepMatch(e.shiftKey ? -1 : 1);
  }
});
$('search-prev').addEventListener('click', () => stepMatch(-1));
$('search-next').addEventListener('click', () => stepMatch(1));

const toolKeys: Record<string, Tool> = {
  v: 'read',
  s: 'select',
  t: 'text',
  e: 'edittext',
  d: 'ink',
  h: 'highlight',
  u: 'underline',
  k: 'strike',
  r: 'box',
  a: 'shape',
  n: 'note',
  w: 'whiteout',
  x: 'redact',
  g: 'eraser',
};

window.addEventListener('keydown', (e) => {
  const typing = e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement;
  const mod = e.ctrlKey || e.metaKey;
  if (mod && e.key.toLowerCase() === 'o') {
    e.preventDefault();
    filePdf.click();
  } else if (mod && e.key.toLowerCase() === 's') {
    e.preventDefault();
    openSaveDialog();
  } else if (mod && e.key.toLowerCase() === 'f' && state.pages.length) {
    e.preventDefault();
    searchInput.focus();
    searchInput.select();
  } else if (typing) {
    return;
  } else if (mod && e.key.toLowerCase() === 'z') {
    e.preventDefault();
    e.shiftKey ? redo() : undo();
  } else if (mod && e.key.toLowerCase() === 'y') {
    e.preventDefault();
    redo();
  } else if (mod && (e.key === '+' || e.key === '=')) {
    e.preventDefault();
    setScale(scale * 1.2);
  } else if (mod && e.key === '-') {
    e.preventDefault();
    setScale(scale / 1.2);
  } else if ((e.key === 'Delete' || e.key === 'Backspace') && findSelected()) {
    e.preventDefault();
    deleteSelected();
  } else if (e.key === 'Escape') {
    select(null);
  } else if (!mod && !e.altKey && toolKeys[e.key.toLowerCase()] && state.pages.length) {
    setTool(toolKeys[e.key.toLowerCase()]);
  }
});

viewer.addEventListener(
  'wheel',
  (e) => {
    if (!e.ctrlKey || !state.pages.length) return;
    e.preventDefault();
    setScale(scale * (e.deltaY < 0 ? 1.1 : 1 / 1.1));
  },
  { passive: false }
);

// Arrastar e soltar PDF na janela.
let dragDepth = 0;
const isFileDrag = (e: DragEvent) => !dragId && !!e.dataTransfer?.types.includes('Files');
window.addEventListener('dragenter', (e) => {
  if (!isFileDrag(e)) return;
  dragDepth++;
  $('drop-hint').classList.add('show');
});
window.addEventListener('dragleave', (e) => {
  if (!isFileDrag(e)) return;
  if (--dragDepth <= 0) $('drop-hint').classList.remove('show');
});
window.addEventListener('dragover', (e) => isFileDrag(e) && e.preventDefault());
window.addEventListener('drop', (e) => {
  if (!isFileDrag(e)) return;
  e.preventDefault();
  dragDepth = 0;
  $('drop-hint').classList.remove('show');
  const files = Array.from(e.dataTransfer!.files).filter((f) => isPdf(f) || isImage(f));
  if (!files.length) return toast('Solte um PDF ou uma imagem.', true);
  // Sem documento aberto: abre (imagens viram PDF). Com documento: junta no final (Ctrl+Z desfaz).
  if (!state.pages.length) {
    const pdf = files.find(isPdf);
    return void (pdf ? openFile(pdf) : openImages(files));
  }
  mergeFiles(files);
});

window.addEventListener('beforeunload', (e) => {
  if (dirty) e.preventDefault();
});

let resizeTimer = 0;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = window.setTimeout(() => views.forEach((v) => v.rendered && drawOverlay(v)), 150);
});

if (window.innerWidth <= 800) $('sidebar').classList.add('closed');
$('font-real').append(...REAL_FONTS.map((f) => new Option(f.label, f.key)));
setupSignaturePad();
setTool('read');
updateButtons();

// PWA: botão de instalar, aviso de offline e atualização do app.
initPwa({ toast });

// Instalado como app: abre o PDF que o sistema mandar ("Abrir com PDFZIN").
interface LaunchParamsLike {
  files?: { getFile(): Promise<File> }[];
}
const launchQueue = (
  window as unknown as { launchQueue?: { setConsumer(cb: (params: LaunchParamsLike) => void): void } }
).launchQueue;
launchQueue?.setConsumer((params) => {
  const handle = params.files?.[0];
  if (!handle) return;
  void (async () => {
    try {
      await openFile(await handle.getFile());
    } catch (error) {
      console.error(error);
      toast('Não consegui abrir o PDF que o sistema mandou.', true);
    }
  })();
});

// Atalho para testes automatizados e para quem quiser integrar.
(window as unknown as { pdfzin: object }).pdfzin = {
  get state() {
    return state;
  },
  openBytes,
  buildPdf: (opts: MakeOptions = {}) => makePdf(state, opts),
};
