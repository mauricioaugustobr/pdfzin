// Copia os recursos do PDF.js (fontes padrão, CMaps, WASM e perfis ICC) para public/pdfjs,
// para o leitor abrir PDFs com fontes asiáticas, imagens JPEG 2000 etc. sem depender de CDN.
import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const src = join(root, 'node_modules', 'pdfjs-dist');
const dest = join(root, 'public', 'pdfjs');

rmSync(dest, { recursive: true, force: true });
mkdirSync(dest, { recursive: true });
for (const dir of ['cmaps', 'standard_fonts', 'wasm', 'iccs']) {
  const from = join(src, dir);
  if (existsSync(from)) cpSync(from, join(dest, dir), { recursive: true });
}
console.log('Recursos do PDF.js copiados para public/pdfjs');

// Motor do OCR (Tesseract.js) e o modelo de português, servidos do próprio site.
const tess = join(root, 'public', 'tesseract');
rmSync(tess, { recursive: true, force: true });
mkdirSync(join(tess, 'lang'), { recursive: true });
cpSync(join(root, 'node_modules', 'tesseract.js', 'dist', 'worker.min.js'), join(tess, 'worker.min.js'));
for (const v of ['', '-simd', '-relaxedsimd']) {
  const file = `tesseract-core${v}-lstm.wasm.js`;
  cpSync(join(root, 'node_modules', 'tesseract.js-core', file), join(tess, file));
}
cpSync(
  join(root, 'node_modules', '@tesseract.js-data', 'por', '4.0.0_best_int', 'por.traineddata.gz'),
  join(tess, 'lang', 'por.traineddata.gz')
);
console.log('Motor do OCR copiado para public/tesseract');
