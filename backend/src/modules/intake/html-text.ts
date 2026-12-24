import { Parser } from 'htmlparser2';

const SKIP = new Set(['head', 'style', 'script', 'title', 'template', 'noscript']);
const BLOCK = new Set(['p', 'div', 'ul', 'ol', 'table', 'pre', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'section', 'article']);
/** Deeper than any real email. The parser gets slower with every level, so it is not taken further. */
const MAX_DEPTH = 1_000;
const TOO_DEEP = new Error('Nested too deeply');

interface Frame {
  tag: 'root' | 'tr' | 'cell' | 'blockquote';
  text: string;
  cells: string[];
  holdsTable: boolean;
}

const tidy = (text: string) =>
  text
    .split('\n')
    .map((l) => l.replace(/[ \t\u00a0]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

/**
 * The text of an HTML email. A table row becomes one line with " | " between its cells: run together,
 * a quantity of 100 next to the size 1/2-13 would read as 1001/2-13.
 */
export function htmlToText(html: string): string {
  const root: Frame = { tag: 'root', text: '', cells: [], holdsTable: false };
  const stack: Frame[] = [root];
  let skipping = 0;
  let depth = 0;
  const top = () => stack[stack.length - 1]!;
  const newline = () => {
    if (top().text && !top().text.endsWith('\n')) top().text += '\n';
  };

  const close = (frame: Frame) => {
    const parent = top();
    if (frame.tag === 'cell') {
      const text = tidy(frame.text);
      if (parent.tag === 'tr') {
        parent.cells.push(frame.holdsTable ? text : text.replace(/\s*\n\s*/g, ' '));
      } else {
        parent.text += ` ${text} `;
      }
    } else if (frame.tag === 'tr') {
      const cells = frame.text.trim() ? [...frame.cells, tidy(frame.text)] : frame.cells;
      // Tables that only arrange a page have cells of several lines; those read better one below the other.
      const layout = cells.some((c) => c.includes('\n'));
      const line = cells.some(Boolean) ? cells.filter((c) => c || !layout).join(layout ? '\n' : ' | ') : '';
      newline();
      if (line) parent.text += `${line}\n`;
    } else if (frame.tag === 'blockquote') {
      newline();
      parent.text += `${tidy(frame.text)
        .split('\n')
        .map((l) => `> ${l}`)
        .join('\n')}\n`;
    }
  };
  /** Closes the innermost open frame of this kind, and any left open inside it. */
  const closeTo = (tag: Frame['tag']) => {
    const at = stack.findLastIndex((f) => f.tag === tag);
    while (at > 0 && stack.length > at) close(stack.pop()!);
  };
  const open = (tag: Frame['tag']) => {
    stack.push({ tag, text: '', cells: [], holdsTable: false });
  };

  const parser = new Parser(
    {
      onopentag(name) {
        if (SKIP.has(name)) skipping++;
        if (++depth > MAX_DEPTH) throw TOO_DEEP;
        if (skipping) return;
        if (name === 'br') top().text += '\n';
        else if (name === 'tr') open('tr');
        else if (name === 'td' || name === 'th') open('cell');
        else if (name === 'blockquote') open('blockquote');
        else if (name === 'li') {
          newline();
          top().text += '- ';
        } else if (BLOCK.has(name)) {
          if (name === 'table') for (const f of stack) f.holdsTable = true;
          newline();
        }
      },
      ontext(data) {
        const text = data.replace(/[\r\n\t ]+/g, ' ');
        // The line breaks between rows of markup are not part of the message.
        if (!skipping && !(text === ' ' && /(^|\n)$/.test(top().text.slice(-1)))) top().text += text;
      },
      onclosetag(name) {
        if (SKIP.has(name)) skipping = Math.max(0, skipping - 1);
        depth--;
        if (skipping) return;
        if (name === 'tr') closeTo('tr');
        else if (name === 'td' || name === 'th') closeTo('cell');
        else if (name === 'blockquote') closeTo('blockquote');
        else if (name === 'li') newline();
        else if (BLOCK.has(name)) {
          newline();
          if (name === 'p' || name === 'table') top().text += '\n';
        }
      },
    },
    { decodeEntities: true },
  );
  try {
    parser.write(html);
    parser.end();
  } catch (err) {
    if (err !== TOO_DEEP) throw err;
    // The words without the layout; no email a person wrote gets here.
    return tidy(html.replace(/<[^<>]*>/g, ' '));
  }
  while (stack.length > 1) close(stack.pop()!);
  return tidy(root.text);
}
