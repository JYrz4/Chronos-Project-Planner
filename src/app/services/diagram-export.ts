import { zipSync } from 'fflate';
import { buildDiagramPdf, diagramPages, pdfTilingBounds, type DiagramBox, type DiagramRaster, type PdfDiagramMeta } from '../../../engine/pdf.js';

export type DiagramExportFormat = 'svg' | 'png' | 'pdf';

export interface DiagramExportOptions {
  /** PNG: one downscaled image of the whole diagram instead of a ZIP of full-size pages. */
  singleImage?: boolean;
}

export interface DiagramExportResult {
  filename: string;
  kind: 'svg' | 'png' | 'zip' | 'pdf';
  pages: number;
  skippedPages: number;
}

export function triggerDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// Browser canvases fail silently above these sizes; the single image is scaled down to fit them.
const MAX_CANVAS_SIDE = 12_000;
const MAX_CANVAS_AREA = 80_000_000;

async function svgToRaster(
  svgString: string,
  mimeType: 'image/png' | 'image/jpeg',
  options: { maxW?: number; maxH?: number; upscale?: number } = {},
): Promise<{ bytes: Uint8Array; blob: Blob; width: number; height: number }> {
  const svgBlob = new Blob([svgString], { type: 'image/svg+xml;charset=utf-8' });
  const url = URL.createObjectURL(svgBlob);
  let canvas: HTMLCanvasElement | null = null;

  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('No se pudo renderizar el diagrama SVG.'));
      el.src = url;
    });

    const maxW = options.maxW ?? 2400;
    const maxH = options.maxH ?? 1600;
    const w0 = Math.max(1, img.width);
    const h0 = Math.max(1, img.height);
    let scale = Math.min(options.upscale ?? 2, maxW / w0, maxH / h0);
    if (w0 * h0 * scale * scale > MAX_CANVAS_AREA) scale = Math.sqrt(MAX_CANVAS_AREA / (w0 * h0));
    const width = Math.max(1, Math.round(w0 * scale));
    const height = Math.max(1, Math.round(h0 * scale));

    canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D no disponible.');

    ctx.fillStyle = '#F7F4EC';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(img, 0, 0, width, height);

    const blob = await new Promise<Blob>((resolve, reject) => {
      canvas!.toBlob(
        (b) => (b ? resolve(b) : reject(new Error('El navegador no pudo generar la imagen (diagrama demasiado grande).'))),
        mimeType,
        0.92,
      );
    });
    const arr = new Uint8Array(await blob.arrayBuffer());
    return { bytes: arr, blob, width, height };
  } finally {
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
    URL.revokeObjectURL(url);
  }
}

/** Composes one page: optional full-width title band, frozen corner/header/column and body window. */
function pageSvg(
  inner: string,
  left: number,
  top: number,
  page: { bodyX: number; bodyY: number; bodyW: number; bodyH: number },
  titleBand = 0,
): string {
  const view = (x: number, y: number, w: number, h: number, vx: number, vy: number) => w > 0 && h > 0
    ? `<svg x="${x}" y="${y}" width="${w}" height="${h}" viewBox="${vx} ${vy} ${w} ${h}" overflow="hidden"><use href="#chronos-root"/></svg>` : '';
  const width = left + page.bodyW;
  const height = top + page.bodyH;
  const safeBand = Math.max(0, Math.min(titleBand, top));
  const hdrY = safeBand;
  const hdrH = top - safeBand;
  return `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">` +
    `<defs><g id="chronos-root">${inner}</g></defs><rect width="${width}" height="${height}" fill="#F7F4EC"/>` +
    (safeBand > 0 ? view(0, 0, width, safeBand, 0, 0) : '') +
    view(0, hdrY, left, hdrH, 0, hdrY) +
    view(left, hdrY, page.bodyW, hdrH, page.bodyX, hdrY) +
    view(0, top, left, page.bodyH, 0, page.bodyY) +
    view(left, top, page.bodyW, page.bodyH, page.bodyX, page.bodyY) +
    `<line x1="0" y1="${top}" x2="${width}" y2="${top}" stroke="#162436" stroke-width="1"/>` +
    (left ? `<line x1="${left}" y1="${safeBand}" x2="${left}" y2="${height}" stroke="#162436" stroke-width="1"/>` : '') + '</svg>';
}

/**
 * Exports a diagram. SVG is the full vector file. PNG is a single image when it fits (or when a downscaled
 * single image is requested), otherwise a ZIP of page images, which is announced in the filename. PDF
 * pages repeat the frozen task column and time scale. Errors are thrown with a readable message.
 */
export async function exportDiagram(
  svgString: string,
  format: DiagramExportFormat,
  baseFilename: string,
  pdfMeta: PdfDiagramMeta,
  options: DiagramExportOptions = {},
): Promise<DiagramExportResult> {
  if (format === 'svg') {
    const filename = `${baseFilename}.svg`;
    triggerDownload(new Blob([svgString], { type: 'image/svg+xml;charset=utf-8' }), filename);
    return { filename, kind: 'svg', pages: 1, skippedPages: 0 };
  }

  const parsed = new DOMParser().parseFromString(svgString, 'image/svg+xml');
  const svg = parsed.documentElement;
  if (svg.localName !== 'svg' || parsed.getElementsByTagName('parsererror').length) throw new Error('El diagrama SVG no es válido.');
  const width = Number(svg.getAttribute('width'));
  const height = Number(svg.getAttribute('height'));

  if (format === 'png' && (options.singleImage || (width <= 2400 && height <= 1600))) {
    const raster = await svgToRaster(svgString, 'image/png', { maxW: MAX_CANVAS_SIDE, maxH: MAX_CANVAS_SIDE,
      upscale: options.singleImage ? 1 : 2 });
    const filename = `${baseFilename}.png`;
    triggerDownload(raster.blob, filename);
    return { filename, kind: 'png', pages: 1, skippedPages: 0 };
  }

  const left = Number(svg.getAttribute('data-chronos-frozen-left') ?? 0) || 0;
  const top = Number(svg.getAttribute('data-chronos-frozen-top') ?? 0) || 0;
  const titleBand = Number(svg.getAttribute('data-chronos-title-band') ?? 0) || 0;
  const rowHeight = Number(svg.getAttribute('data-chronos-row-height') ?? 0) || undefined;
  const colBoundariesAttr = svg.getAttribute('data-chronos-col-boundaries');
  const colBoundaries = colBoundariesAttr
    ? colBoundariesAttr.split(',').map((v) => Number(v.trim())).filter(Number.isFinite)
    : undefined;
  const content: DiagramBox[] = Array.from(svg.querySelectorAll('[data-chronos-content]')).map((el) => ({
    x: Number(el.getAttribute('x')), y: Number(el.getAttribute('y')),
    width: Number(el.getAttribute('width')), height: Number(el.getAttribute('height')),
  }));
  const { maxWidth, maxHeight } = pdfTilingBounds(pdfMeta);
  const { pages, skipped } = diagramPages(width, height, {
    frozenLeft: left, frozenTop: top, rowHeight, colBoundaries,
    content: content.length ? content : undefined,
    maxWidth, maxHeight,
  });
  const serializer = new XMLSerializer();
  const inner = Array.from(svg.childNodes).map((node) => serializer.serializeToString(node)).join('');
  const rasters: DiagramRaster[] = [];
  const pngFiles: Record<string, Uint8Array> = {};
  for (const [index, page] of pages.entries()) {
    const raster = await svgToRaster(pageSvg(inner, left, top, page, titleBand), format === 'png' ? 'image/png' : 'image/jpeg');
    const rowsLabel = rowHeight ? `filas ${Math.floor((page.bodyY - top) / rowHeight) + 1}–${Math.ceil((page.bodyY - top + page.bodyH) / rowHeight)}` : `fila ${page.row + 1}`;
    const label = `${rowsLabel} · tramo ${page.column + 1}`;
    if (format === 'pdf') rasters.push({ ...raster, label });
    else pngFiles[`${baseFilename}-${String(index + 1).padStart(3, '0')}-de-${pages.length}.png`] = raster.bytes;
  }

  if (format === 'pdf') {
    const filename = `${baseFilename}.pdf`;
    triggerDownload(new Blob([new Uint8Array(buildDiagramPdf(rasters, pdfMeta))], { type: 'application/pdf' }), filename);
    return { filename, kind: 'pdf', pages: pages.length, skippedPages: skipped };
  }
  const filename = `${baseFilename}-${pages.length}-imagenes.zip`;
  triggerDownload(new Blob([new Uint8Array(zipSync(pngFiles, { level: 0 }))], { type: 'application/zip' }), filename);
  return { filename, kind: 'zip', pages: pages.length, skippedPages: skipped };
}
