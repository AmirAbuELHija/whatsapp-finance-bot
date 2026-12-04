/** SVG → PNG with resvg (Rust, no browser) and the fonts bundled in assets/fonts. */
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Resvg } from '@resvg/resvg-js';

const FONT_DIR = fileURLToPath(new URL('../../../assets/fonts/', import.meta.url));

let fontFiles: string[] | undefined;
const fonts = (): string[] =>
  (fontFiles ??= readdirSync(FONT_DIR)
    .filter((f) => f.endsWith('.ttf'))
    .map((f) => FONT_DIR + f));

export function svgToPng(svg: string, width: number): Uint8Array {
  const resvg = new Resvg(svg, {
    fitTo: { mode: 'width', value: width },
    font: { fontFiles: fonts(), loadSystemFonts: false, defaultFontFamily: 'Noto Sans' },
    background: '#FFFFFF',
  });
  return resvg.render().asPng();
}
