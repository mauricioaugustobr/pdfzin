// Todas as coordenadas das edições ficam no espaço do usuário do PDF (pontos, eixo Y para cima),
// as mesmas que o pdf-lib usa ao salvar. Assim a tela e o arquivo final batem em qualquer zoom ou giro.

export type Tool =
  | 'read'
  | 'select'
  | 'text'
  | 'edittext'
  | 'ink'
  | 'highlight'
  | 'underline'
  | 'strike'
  | 'box'
  | 'shape'
  | 'note'
  | 'whiteout'
  | 'redact'
  | 'eraser';

/** Fonte do texto. Sem `name`: uma das 12 fontes padrão (Helvetica, Times, Courier). Com `name`: fonte embutida (ver fonts.ts). */
export interface FontSpec {
  family: 'sans' | 'serif' | 'mono';
  bold: boolean;
  italic: boolean;
  name?: string;
}

/** Uma página do documento final: aponta para uma página de um PDF de origem. */
export interface PageRef {
  id: string;
  /** Índice em `sources`. */
  src: number;
  /** Índice da página (0..n-1) no PDF de origem. */
  index: number;
  /** Giro extra aplicado no PDFZIN (0, 90, 180, 270), somado ao /Rotate original. */
  rot: number;
}

interface AnnotBase {
  id: string;
}

export interface TextAnnot extends AnnotBase {
  kind: 'text';
  /** Início da linha de base da primeira linha. */
  x: number;
  y: number;
  size: number;
  color: string;
  text: string;
  /** Ângulo (graus, anti-horário) para o texto ficar em pé na página girada. */
  rot: number;
  /** Sem `font`: Helvetica normal. */
  font?: FontSpec;
}

export interface InkAnnot extends AnnotBase {
  kind: 'ink';
  /** Pontos [x0, y0, x1, y1, ...]. */
  points: number[];
  color: string;
  width: number;
}

export interface RectAnnot extends AnnotBase {
  kind: 'rect';
  /**
   * `whiteout` pinta com `color` (branco no Corretivo, a cor do fundo na edição de texto).
   * `redact` é a tarja: no PDF final a página vira imagem e o que estiver embaixo some de verdade.
   * `underline`/`strike` desenham uma linha embaixo/no meio da área marcada.
   */
  mode: 'highlight' | 'box' | 'whiteout' | 'redact' | 'underline' | 'strike';
  /** Canto inferior esquerdo. */
  x: number;
  y: number;
  w: number;
  h: number;
  color: string;
  width: number;
}

export interface ImageAnnot extends AnnotBase {
  kind: 'image';
  /** Canto inferior esquerdo no sistema girado da imagem. */
  x: number;
  y: number;
  w: number;
  h: number;
  rot: number;
  /** data:image/png ou data:image/jpeg */
  src: string;
}

export type ShapeKind = 'arrow' | 'line' | 'ellipse' | 'check' | 'cross';

/** Formas de dois pontos: seta e linha vão de (x1,y1) a (x2,y2); elipse, ✓ e ✗ ocupam a caixa entre eles. */
export interface ShapeAnnot extends AnnotBase {
  kind: 'shape';
  shape: ShapeKind;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  color: string;
  width: number;
}

/** Nota adesiva: vira um comentário de verdade no PDF (abre no Acrobat, no Chrome etc.). */
export interface NoteAnnot extends AnnotBase {
  kind: 'note';
  /** Canto superior esquerdo do ícone. */
  x: number;
  y: number;
  text: string;
  color: string;
}

export type Annot = TextAnnot | InkAnnot | RectAnnot | ImageAnnot | ShapeAnnot | NoteAnnot;

/** Valor de um campo de formulário: texto, item escolhido ou caixa marcada. */
export type FormValue = string | boolean;

export interface Watermark {
  text: string;
  size: number;
  color: string;
  opacity: number;
}

export interface DocState {
  pages: PageRef[];
  annots: Record<string, Annot[]>;
  /** Campos preenchidos, por `${src}:${nome do campo}`. */
  forms?: Record<string, FormValue>;
  watermark?: Watermark | null;
}
