# PDFZIN

Leitor e editor de PDF **grátis e open source** que roda 100% no navegador. Seu arquivo nunca sai do seu computador: não tem servidor, não tem cadastro, não tem marca d'água.

**Use agora:** https://mauricioaugustobr.github.io/pdfzin/

## O que dá pra fazer

**Ler**
- Abrir qualquer PDF (botão, `Ctrl+O` ou arrastando o arquivo pra janela), inclusive protegido por senha
- Rolagem contínua, zoom (`Ctrl +`/`Ctrl -`, `Ctrl` + roda do mouse) e miniaturas das páginas
- Selecionar e copiar o texto do PDF
- Buscar texto (`Ctrl+F`), sem ligar pra acento ou maiúscula: "acao" acha "Ação"
- **OCR** pra PDF escaneado (Mais › Reconhecer texto): reconhece o português no próprio navegador e aí dá pra buscar, copiar e editar o texto; o PDF baixado sai pesquisável

**Editar**
- **Editar texto** que já está no PDF: clique numa linha e reescreva no lugar, com tamanho, cor, negrito/itálico e estilo de fonte (sem serifa, serifada ou monoespaçada) parecidos com os originais
- **Texto** em qualquer lugar da página (com acentos, várias linhas, cor e tamanho), em Helvetica, Times, Courier ou 10 fontes embutidas de verdade no arquivo (Roboto, Open Sans, Lato, Montserrat, Poppins, Merriweather, Lora, Playfair Display, Roboto Mono e Dancing Script), com negrito e itálico
- **Desenho** à mão livre
- **Marca-texto**, **sublinhado** e **riscado**
- **Retângulo** e **formas**: seta, linha, círculo, ✓ e ✗ (com `Shift` a linha fica reta)
- **Nota adesiva**: vira um comentário de verdade no PDF, que abre no Acrobat, no Chrome e em outros leitores
- **Corretivo** (cobre com branco)
- **Tarja**: esconde de verdade. No PDF baixado a página com tarja vira imagem, então o que estava embaixo não dá mais pra copiar nem buscar
- **Borracha**: apaga as edições em que você passar
- **Imagem** (PNG, JPG, WebP, GIF)
- **Assinatura** desenhada com mouse ou dedo, que fica guardada no aparelho pra usar de novo com um clique
- **Data** de hoje carimbada na página
- **Preencher formulários** (Mais › Preencher formulário): campos de texto, caixas de marcar, opções e listas. No PDF baixado os valores ficam gravados na página
- Mover, redimensionar, mudar cor e apagar qualquer edição (ferramenta "Ajustar")
- Desfazer e refazer (`Ctrl+Z` / `Ctrl+Y`)

**Páginas**
- Girar, reordenar (arrastando ou com ↑ ↓), excluir
- Juntar outros PDFs ou imagens no final (botão "+ PDF" ou arrastando mais arquivos)
- Inserir página em branco
- **Extrair** páginas num PDF novo ou **dividir** o PDF (uma página por arquivo, ou a cada N páginas), baixando um `.zip`
- **Exportar páginas como imagem** (PNG ou JPG, em 96, 150 ou 300 dpi)
- **Converter imagens em PDF**: abra ou arraste fotos e cada uma vira uma página

No fim, **Baixar PDF** (`Ctrl+S`) gera um PDF novo com tudo gravado nas páginas. Na mesma janela dá pra:

- **Comprimir**: recomprime as fotos do PDF (bom pra escaneados) ou, no modo máximo, transforma as páginas em imagem
- **Proteger com senha**
- Colocar **marca d'água** (texto, cor e opacidade, com prévia na tela)
- Adicionar o selo opcional "Editado com PDFZIN" no rodapé (vem desmarcado)

**No aparelho**
- Instala como app (Chrome, Edge, Android) ou pela Tela de Início (iPhone/iPad)
- Depois da primeira visita, abre e funciona **sem internet**
- Abre PDFs direto do sistema ("Abrir com PDFZIN") em navegadores Chromium

### Atalhos

| Tecla | Ferramenta |
| --- | --- |
| `V` | Ler |
| `S` | Ajustar |
| `T` | Texto |
| `E` | Editar texto |
| `D` | Desenho |
| `H` | Marca-texto |
| `U` | Sublinhar |
| `K` | Riscar |
| `R` | Retângulo |
| `A` | Formas |
| `N` | Nota |
| `W` | Corretivo |
| `X` | Tarja |
| `G` | Borracha |
| `Delete` | Apaga a edição selecionada |

## Bom saber

- O **corretivo cobre visualmente**, mas o texto original continua dentro do arquivo (dá pra selecionar e copiar). Pra esconder dado sensível de verdade, use a **tarja**.
- A **tarja** transforma a página inteira em imagem no PDF baixado (200 dpi): o resto do texto dessa página deixa de ser selecionável. As outras páginas continuam iguais.
- **Editar texto** cobre a linha original com a cor do fundo e escreve o texto novo por cima, com a fonte padrão mais parecida (Helvetica, Times ou Courier). Em fundo liso fica igual; em cima de foto ou degradê a capa aparece. O texto antigo continua dentro do arquivo (sai na busca e ao copiar), como no corretivo. Apagar todo o texto da linha remove ela da página.
- As fontes padrão (Helvetica, Times, Courier) cobrem o português inteiro; letras fora delas usam uma fonte embutida automaticamente. Símbolos que nenhuma fonte tem (como ✓ digitado) saem como "?": para ✓ e ✗ use as formas.
- O **OCR** baixa o modelo de português (~11 MB) só na primeira vez que for usado; depois funciona offline também.
- PDFs protegidos por senha abrem com a senha e podem ser salvos de novo; escolha uma senha nova na hora de baixar se quiser manter a proteção.
- Os formulários são "achatados" no PDF baixado: o valor vira parte da página e o campo deixa de ser editável.

## Rodando no seu computador

Precisa de Node.js 22 ou mais novo.

```bash
git clone https://github.com/mauricioaugustobr/pdfzin.git
cd pdfzin
npm install
npm run dev      # abre em http://localhost:5173
npm run build    # gera o site estático em dist/
npm run icons    # regera os ícones do app (só se mudar o desenho)
```

O `dist/` é só HTML, CSS e JS: dá pra publicar em qualquer hospedagem estática (GitHub Pages, Netlify, Vercel, Cloudflare Pages). Este repositório publica sozinho no GitHub Pages a cada push na `main` (`.github/workflows/deploy.yml`).

## Instalar no aparelho e usar offline

O PDFZIN é um PWA: depois da primeira visita ele fica guardado no aparelho e abre sem internet.

- **Chrome, Edge e Android:** aparece o botão **⤓ Instalar** na barra de cima (ou use o ícone de instalar na barra de endereço). Vira um app com ícone próprio, em janela separada.
- **iPhone e iPad (Safari):** toque em **Compartilhar** e depois em **Adicionar à Tela de Início**.
- **Sem internet:** o app inteiro (HTML, CSS, JS, fontes e recursos do PDF.js) fica em cache na primeira carga. Depois disso, abrir, ler e editar funciona offline; só o download de uma versão nova precisa de rede.
- **Abrir com PDFZIN:** instalado num navegador Chromium, o PDFZIN aparece na lista de apps pra abrir arquivos `.pdf` do sistema (no Windows, "Abrir com"; no Android, no compartilhar).
- **Atualização:** quando sai versão nova, aparece o botão **↻ Atualizar**; ele troca o cache e recarrega. Sem clicar, você continua na versão que já está no aparelho.

O service worker só existe na versão de produção: em `npm run dev` não há cache, então sempre roda o código atual. Pra testar offline, use `npm run build && npm run preview`.

O `dist/sw.js` é gerado no build a partir de `src/sw.js`: o Vite injeta a lista de arquivos e um hash do conteúdo como versão do cache. Mexeu em `src/sw.js`? Rode o build e confira o arquivo gerado.

## Como funciona

- [PDF.js](https://github.com/mozilla/pdf.js) (Mozilla) desenha as páginas e a camada de texto.
- [pdf-lib](https://github.com/cantoo-scribe/pdf-lib) (fork da Cantoo, com suporte a senha) monta o PDF final: copia as páginas na ordem e giro escolhidos e grava as edições no conteúdo de cada página.
- As edições ficam guardadas em coordenadas do próprio PDF, então o que você vê na tela é o que sai no arquivo, em qualquer zoom ou giro.
- [Tesseract.js](https://github.com/naptha/tesseract.js) faz o OCR no navegador; fontes do Google Fonts (licença OFL) vão embutidas no PDF.
- TypeScript sem framework, empacotado com Vite.

```
src/
  main.ts       interface, visualização, ferramentas, busca e páginas
  draw.ts       desenha as edições na tela
  geometry.ts   coordenadas, seleção e redimensionamento
  save.ts       gera o PDF final (pdf-lib): edições, formulário, tarja, OCR, compressão, senha
  files.ts      baixar, zipar, intervalos de páginas
  fonts.ts      fontes embutidas (public/fonts)
  ocr.ts        OCR com Tesseract.js (public/tesseract)
  pdf.ts        abre PDFs com o PDF.js
  types.ts      tipos das páginas e edições
```

## Contribuindo

Issues e pull requests são bem-vindos. Ideias pra próximas versões: tema claro, comparar dois PDFs, assinatura digital com certificado.

## Licença

[MIT](LICENSE). Use, copie, modifique e distribua à vontade.

---

**English:** PDFZIN is a free, open source PDF reader and editor that runs entirely in your browser — edit existing text, fill forms, sign, annotate, truly redact, OCR scanned pages, merge/split/extract pages, compress, password-protect, watermark, and convert between PDF and images. Your file never leaves your device. MIT licensed.
