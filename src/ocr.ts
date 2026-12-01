// OCR para PDFs escaneados, 100% no navegador (Tesseract.js). O motor e o modelo de português ficam em
// public/tesseract e só são baixados na primeira vez que alguém usa o OCR.

import type { PDFPageProxy } from './pdf';
import type { TextLine } from './textedit';

type TesseractWorker = Awaited<ReturnType<typeof import('tesseract.js')['createWorker']>>;

let worker: Promise<TesseractWorker> | null = null;
let report: (msg: string) => void = () => undefined;

function getWorker(): Promise<TesseractWorker> {
  if (!worker) {
    const base = new URL('./tesseract/', document.baseURI).href;
    worker = import('tesseract.js').then(({ createWorker, OEM }) =>
      createWorker('por', OEM.LSTM_ONLY, {
        workerPath: base + 'worker.min.js',
        corePath: base,
        langPath: base + 'lang',
        gzip: true,
        workerBlobURL: false,
        logger: (m) => {
          if (m.status === 'recognizing text') report(`lendo ${Math.round(m.progress * 100)}%`);
          else if (m.progress < 1) report('preparando o OCR…');
        },
      })
    );
    worker.catch(() => (worker = null));
  }
  return worker;
}

/**
 * Reconhece o texto da página e devolve as linhas no espaço do PDF, no mesmo formato da edição de texto.
 * `rotation` é o giro com que a página aparece (o texto fica em pé nessa orientação).
 */
export async function ocrPage(page: PDFPageProxy, rotation: number, onProgress: (msg: string) => void): Promise<TextLine[]> {
  report = onProgress;
  // ~300 dpi, sem passar de ~12 megapixels.
  const vp1 = page.getViewport({ scale: 1, rotation });
  const k = Math.min(300 / 72, Math.sqrt(12_000_000 / (vp1.width * vp1.height)));
  const viewport = page.getViewport({ scale: k, rotation });
  const canvas = document.createElement('canvas');
  canvas.width = Math.floor(viewport.width);
  canvas.height = Math.floor(viewport.height);
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvas, viewport }).promise;

  const w = await getWorker();
  const { data } = await w.recognize(canvas, {}, { blocks: true, text: false });
  const lines: TextLine[] = [];
  const toPdf = (x: number, y: number) => viewport.convertToPdfPoint(x, y) as [number, number];
  for (const block of data.blocks ?? [])
    for (const para of block.paragraphs)
      for (const line of para.lines) {
        const text = line.text.replace(/\s+/g, ' ').trim();
        if (!text || line.confidence < 30) continue;
        const { bbox, baseline } = line;
        const slope = baseline.x1 !== baseline.x0 ? (baseline.y1 - baseline.y0) / (baseline.x1 - baseline.x0) : 0;
        const by = baseline.y0 + slope * (bbox.x0 - baseline.x0);
        // Do topo da linha até a base ≈ 72% do tamanho da fonte.
        const size = Math.max(4, by - bbox.y0) / 0.72 / k;
        const [x, y] = toPdf(bbox.x0, by);
        lines.push({
          text,
          x,
          y,
          rot: rotation,
          size,
          width: (bbox.x1 - bbox.x0) / k,
          ascent: Math.max(size * 0.7, (by - bbox.y0) / k),
          descent: Math.max(size * 0.15, (bbox.y1 - by) / k),
          font: { family: 'sans', bold: false, italic: false },
        });
      }
  return lines;
}
