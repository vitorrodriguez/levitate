function isSafeHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function appendLink(
  parent: Node,
  label: string,
  href: string,
  onOpenLink?: (url: string) => void
): void {
  if (!isSafeHttpUrl(href)) {
    parent.appendChild(document.createTextNode(label));
    return;
  }
  const a = document.createElement('a');
  a.className = 'md-link';
  a.href = href;
  a.textContent = label;
  a.title = href;
  a.rel = 'noopener noreferrer';
  if (onOpenLink) {
    a.addEventListener('click', (e) => {
      e.preventDefault();
      onOpenLink(href);
    });
  } else {
    a.target = '_blank';
  }
  parent.appendChild(a);
}

function appendInlineFormatted(
  parent: Node,
  text: string,
  onOpenLink?: (url: string) => void
): void {
  // Ordered inline matcher: code span, markdown link, bold, italic, bare http(s) URL
  const tokenRegex =
    /(`[^`\n]+`)|(\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\))|(\*\*([^*\n]+)\*\*)|(\*([^*\n]+)\*)|(https?:\/\/[^\s<>"')\]]+)/g;

  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = tokenRegex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parent.appendChild(document.createTextNode(text.slice(lastIndex, match.index)));
    }

    if (match[1]) {
      const code = document.createElement('code');
      code.className = 'md-code';
      code.textContent = match[1].slice(1, -1);
      parent.appendChild(code);
    } else if (match[2] && match[3] && match[4]) {
      appendLink(parent, match[3], match[4], onOpenLink);
    } else if (match[5] && match[6]) {
      const strong = document.createElement('strong');
      strong.className = 'md-strong';
      appendInlineFormatted(strong, match[6], onOpenLink);
      parent.appendChild(strong);
    } else if (match[7] && match[8]) {
      const em = document.createElement('em');
      em.textContent = match[8];
      parent.appendChild(em);
    } else if (match[9]) {
      let url = match[9];
      let trailing = '';
      while (/[.,;:!?]$/.test(url)) {
        trailing = url.slice(-1) + trailing;
        url = url.slice(0, -1);
      }
      appendLink(parent, url, url, onOpenLink);
      if (trailing) {
        parent.appendChild(document.createTextNode(trailing));
      }
    }

    lastIndex = tokenRegex.lastIndex;
  }

  if (lastIndex < text.length) {
    parent.appendChild(document.createTextNode(text.slice(lastIndex)));
  }
}

function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1);
  return trimmed.split('|').map((cell) => cell.trim());
}

function isTableSeparatorLine(line: string): boolean {
  const trimmed = line.trim();
  return /^\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?$/.test(trimmed);
}

function startsTableAt(lines: string[], idx: number): boolean {
  if (idx + 1 >= lines.length) return false;
  return lines[idx]!.includes('|') && isTableSeparatorLine(lines[idx + 1]!);
}

interface RenderedMarkdown {
  fragment: DocumentFragment;
  /**
   * Up to where new text at the end changes nothing anymore: after a complete blank line, outside a code
   * block. In characters of the text and in elements of `fragment`.
   */
  settled: { chars: number; nodes: number };
}

function renderMarkdown(markdown: string, onOpenLink?: (url: string) => void): RenderedMarkdown {
  const frag = document.createDocumentFragment();
  const rawLines = markdown.split('\n');
  const lines = rawLines.map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));
  const settled = { chars: 0, nodes: 0 };

  let i = 0;
  let settledLine = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      // The last line may still grow.
      if (i < lines.length) {
        for (; settledLine < i; settledLine += 1) settled.chars += rawLines[settledLine]!.length + 1;
        settled.nodes = frag.childNodes.length;
      }
      continue;
    }

    // Fenced code block
    if (trimmed.startsWith('```')) {
      const lang = trimmed.slice(3).trim();
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i]!.trim().startsWith('```')) {
        codeLines.push(lines[i]!);
        i += 1;
      }
      if (i < lines.length) i += 1;

      const pre = document.createElement('pre');
      pre.className = 'md-pre';
      if (lang) pre.dataset.lang = lang;
      const code = document.createElement('code');
      code.textContent = codeLines.join('\n');
      pre.appendChild(code);
      frag.appendChild(pre);
      continue;
    }

    // GFM Markdown table
    if (startsTableAt(lines, i)) {
      const headers = splitTableRow(line);
      i += 2; // skip header + separator
      const rows: string[][] = [];
      while (
        i < lines.length &&
        lines[i]!.includes('|') &&
        lines[i]!.trim().length > 0 &&
        !lines[i]!.trim().startsWith('```')
      ) {
        rows.push(splitTableRow(lines[i]!));
        i += 1;
      }

      const wrap = document.createElement('div');
      wrap.className = 'md-table-wrap';
      const table = document.createElement('table');
      table.className = 'md-table';

      const thead = document.createElement('thead');
      const headTr = document.createElement('tr');
      for (const h of headers) {
        const th = document.createElement('th');
        appendInlineFormatted(th, h, onOpenLink);
        headTr.appendChild(th);
      }
      thead.appendChild(headTr);
      table.appendChild(thead);

      if (rows.length > 0) {
        const tbody = document.createElement('tbody');
        for (const row of rows) {
          const tr = document.createElement('tr');
          for (let col = 0; col < headers.length; col++) {
            const td = document.createElement('td');
            appendInlineFormatted(td, row[col] ?? '', onOpenLink);
            tr.appendChild(td);
          }
          tbody.appendChild(tr);
        }
        table.appendChild(tbody);
      }

      wrap.appendChild(table);
      frag.appendChild(wrap);
      continue;
    }

    // Horizontal rule
    if (/^([-*_])\1{2,}$/.test(trimmed)) {
      const hr = document.createElement('hr');
      hr.className = 'md-hr';
      frag.appendChild(hr);
      i += 1;
      continue;
    }

    // Heading (# to ####)
    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      const tag = `h${Math.min(5, level + 1)}` as 'h2' | 'h3' | 'h4' | 'h5';
      const heading = document.createElement(tag);
      heading.className = `md-h md-h${level}`;
      appendInlineFormatted(heading, headingMatch[2]!, onOpenLink);
      frag.appendChild(heading);
      i += 1;
      continue;
    }

    // Blockquote
    if (trimmed.startsWith('>')) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i]!.trim().startsWith('>')) {
        quoteLines.push(lines[i]!.trim().replace(/^>\s?/, ''));
        i += 1;
      }
      const bq = document.createElement('blockquote');
      bq.className = 'md-quote';
      appendInlineFormatted(bq, quoteLines.join('\n'), onOpenLink);
      frag.appendChild(bq);
      continue;
    }

    // Unordered list (supports indentation for sub-bullets)
    if (/^\s*[-*•]\s+/.test(line)) {
      const ul = document.createElement('ul');
      ul.className = 'md-list';
      while (i < lines.length && /^\s*[-*•]\s+/.test(lines[i]!)) {
        const curLine = lines[i]!;
        const indent = curLine.search(/\S/);
        const itemText = curLine.replace(/^\s*[-*•]\s+/, '');
        const li = document.createElement('li');
        if (indent >= 2) {
          li.className = 'md-subitem';
        }
        appendInlineFormatted(li, itemText, onOpenLink);
        ul.appendChild(li);
        i += 1;
      }
      frag.appendChild(ul);
      continue;
    }

    // Ordered list
    if (/^\s*\d+[.)]\s+/.test(line)) {
      const ol = document.createElement('ol');
      ol.className = 'md-list md-ol';
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i]!)) {
        const curLine = lines[i]!;
        const indent = curLine.search(/\S/);
        const itemText = curLine.replace(/^\s*\d+[.)]\s+/, '');
        const li = document.createElement('li');
        if (indent >= 2) {
          li.className = 'md-subitem';
        }
        appendInlineFormatted(li, itemText, onOpenLink);
        ol.appendChild(li);
        i += 1;
      }
      frag.appendChild(ol);
      continue;
    }

    // Paragraph (join contiguous non-structural lines)
    const paraLines: string[] = [];
    while (i < lines.length) {
      const cur = lines[i]!;
      const curTrim = cur.trim();
      if (
        !curTrim ||
        curTrim.startsWith('```') ||
        startsTableAt(lines, i) ||
        /^([-*_])\1{2,}$/.test(curTrim) ||
        /^(#{1,4})\s+/.test(curTrim) ||
        curTrim.startsWith('>') ||
        /^\s*[-*•]\s+/.test(cur) ||
        /^\s*\d+[.)]\s+/.test(cur)
      ) {
        break;
      }
      paraLines.push(curTrim);
      i += 1;
    }
    const p = document.createElement('p');
    p.className = 'md-p';
    appendInlineFormatted(p, paraLines.join(' '), onOpenLink);
    frag.appendChild(p);
  }

  return { fragment: frag, settled };
}

/**
 * Text that grows. Only the end is rebuilt on each change: in a long reply, rebuilding everything freezes
 * the panel and undoes the selection of someone copying an excerpt.
 */
export class MarkdownView {
  readonly element = document.createElement('div');
  private text = '';
  private settled = { chars: 0, nodes: 0 };

  constructor(private readonly onOpenLink?: (url: string) => void) {
    this.element.className = 'md-body';
  }

  set(text: string): void {
    if (text === this.text) return;
    if (!text.startsWith(this.text.slice(0, this.settled.chars))) this.settled = { chars: 0, nodes: 0 };
    this.text = text;
    while (this.element.childNodes.length > this.settled.nodes) this.element.lastChild!.remove();
    const { fragment, settled } = renderMarkdown(text.slice(this.settled.chars), this.onOpenLink);
    this.element.append(fragment);
    this.settled = { chars: this.settled.chars + settled.chars, nodes: this.settled.nodes + settled.nodes };
  }
}
