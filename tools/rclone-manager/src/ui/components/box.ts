import { displayWidth, padEnd, truncate } from '../../utils/format.js';
import { c } from './theme.js';

export type BoxSection = Array<[label: string, value: string] | string>;

/** Render a rounded box with a centered title and separated sections. Every line fits `width` exactly. */
export function renderBox(title: string, sections: BoxSection[], width: number, labelWidth = 13): string[] {
  const inner = Math.max(20, width - 4);
  const border = (s: string) => c.dim(s);
  const lines: string[] = [];
  lines.push(border(`╭${'─'.repeat(inner + 2)}╮`));
  const titleText = truncate(title, inner);
  const tw = displayWidth(titleText);
  const left = Math.floor((inner - tw) / 2);
  lines.push(`${border('│')} ${' '.repeat(left)}${c.title(titleText)}${' '.repeat(inner - tw - left)} ${border('│')}`);
  for (const section of sections) {
    lines.push(border(`├${'─'.repeat(inner + 2)}┤`));
    for (const row of section) {
      let text: string;
      if (typeof row === 'string') {
        text = row;
      } else {
        const [label, value] = row;
        const lbl = padEnd(`${label}:`, labelWidth);
        text = `${c.dim(lbl)}${truncate(value, inner - labelWidth)}`;
      }
      lines.push(`${border('│')} ${padEnd(truncate(text, inner), inner)} ${border('│')}`);
    }
  }
  lines.push(border(`╰${'─'.repeat(inner + 2)}╯`));
  return lines;
}

/** A text progress bar of a given width. */
export function progressBar(pct: number, width: number): string {
  const w = Math.max(5, width);
  const filled = Math.round((Math.max(0, Math.min(100, pct)) / 100) * w);
  return c.accent('█'.repeat(filled)) + c.dim('░'.repeat(w - filled));
}
