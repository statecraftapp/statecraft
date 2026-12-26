// Convert plan Markdown into Notion block objects with rich_text runs.
// Supports headings, paragraphs, bullet/numbered lists, fenced code, blockquotes,
// and inline bold/italic/code/links. Splits rich_text runs at Notion's 2000-char
// limit; callers batch blocks to Notion's 100-block request cap.

const MAX_TEXT = 2000; // Notion rich_text content limit

interface Annotations {
  bold?: boolean;
  italic?: boolean;
  code?: boolean;
}
interface RichText {
  type: 'text';
  text: { content: string; link?: { url: string } };
  annotations?: Annotations;
}
// Loose Notion block shape: { type, [type]: { rich_text, ... } }.
export type NotionBlock = Record<string, unknown>;

function pushPlain(out: RichText[], content: string, annotations?: Annotations): void {
  if (!content) return;
  for (let i = 0; i < content.length; i += MAX_TEXT) {
    out.push({ type: 'text', text: { content: content.slice(i, i + MAX_TEXT) }, annotations });
  }
}

// Order ** and __ before * and _ so bold matches before italic. Nested emphasis is not supported.
const INLINE_RE =
  /\[([^\]]+)\]\(([^)\s]+)\)|`([^`]+)`|\*\*([^*]+)\*\*|__([^_]+)__|\*([^*]+)\*|_([^_]+)_/;

function parseInline(text: string): RichText[] {
  const out: RichText[] = [];
  let rest = text;
  while (rest.length > 0) {
    const m = INLINE_RE.exec(rest);
    if (!m) {
      pushPlain(out, rest);
      break;
    }
    if (m.index > 0) pushPlain(out, rest.slice(0, m.index));
    if (m[1] !== undefined) {
      out.push({ type: 'text', text: { content: m[1], link: { url: m[2] } } });
    } else if (m[3] !== undefined) {
      out.push({ type: 'text', text: { content: m[3] }, annotations: { code: true } });
    } else if (m[4] !== undefined || m[5] !== undefined) {
      out.push({ type: 'text', text: { content: (m[4] ?? m[5])! }, annotations: { bold: true } });
    } else if (m[6] !== undefined || m[7] !== undefined) {
      out.push({ type: 'text', text: { content: (m[6] ?? m[7])! }, annotations: { italic: true } });
    }
    rest = rest.slice(m.index + m[0].length);
  }
  if (out.length === 0) out.push({ type: 'text', text: { content: '' } });
  return out;
}

function plainRuns(content: string): RichText[] {
  const out: RichText[] = [];
  pushPlain(out, content);
  if (out.length === 0) out.push({ type: 'text', text: { content: '' } });
  return out;
}

// Map fence languages to Notion's allowed set; unknown values fall back to "plain text".
const LANG_ALIAS: Record<string, string> = {
  ts: 'typescript',
  tsx: 'typescript',
  js: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  sh: 'shell',
  zsh: 'shell',
  yml: 'yaml',
  md: 'markdown',
  py: 'python',
  rb: 'ruby',
  rs: 'rust',
  kt: 'kotlin',
};
const NOTION_LANGS = new Set([
  'bash', 'c', 'c#', 'c++', 'css', 'diff', 'docker', 'go', 'graphql', 'html', 'java',
  'javascript', 'json', 'kotlin', 'markdown', 'php', 'plain text', 'python', 'ruby', 'rust',
  'scss', 'shell', 'sql', 'swift', 'typescript', 'xml', 'yaml',
]);
function notionLanguage(lang: string | undefined): string {
  if (!lang) return 'plain text';
  const l = lang.trim().toLowerCase();
  const mapped = LANG_ALIAS[l] ?? l;
  return NOTION_LANGS.has(mapped) ? mapped : 'plain text';
}

export function markdownToNotionBlocks(markdown: string): NotionBlock[] {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const blocks: NotionBlock[] = [];
  let para: string[] = [];
  let quote: string[] = [];

  const flushPara = () => {
    if (para.length) {
      blocks.push({ type: 'paragraph', paragraph: { rich_text: parseInline(para.join('\n')) } });
      para = [];
    }
  };
  const flushQuote = () => {
    if (quote.length) {
      blocks.push({ type: 'quote', quote: { rich_text: parseInline(quote.join('\n')) } });
      quote = [];
    }
  };
  const flushAll = () => {
    flushPara();
    flushQuote();
  };

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const trimmed = raw.trim();

    const fence = /^```(\S+)?\s*$/.exec(trimmed);
    if (fence) {
      flushAll();
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !/^```/.test(lines[i].trim())) {
        codeLines.push(lines[i]);
        i++;
      }
      blocks.push({
        type: 'code',
        code: { rich_text: plainRuns(codeLines.join('\n')), language: notionLanguage(fence[1]) },
      });
      continue;
    }

    if (trimmed === '') {
      flushAll();
      continue;
    }

    const heading = /^(#{1,6})\s+(.*)$/.exec(trimmed);
    if (heading) {
      flushAll();
      const level = Math.min(heading[1].length, 3);
      const key = level === 1 ? 'heading_1' : level === 2 ? 'heading_2' : 'heading_3';
      blocks.push({ type: key, [key]: { rich_text: parseInline(heading[2]) } });
      continue;
    }

    const bullet = /^[-*+]\s+(.*)$/.exec(trimmed);
    if (bullet) {
      flushAll();
      blocks.push({ type: 'bulleted_list_item', bulleted_list_item: { rich_text: parseInline(bullet[1]) } });
      continue;
    }

    const numbered = /^\d+[.)]\s+(.*)$/.exec(trimmed);
    if (numbered) {
      flushAll();
      blocks.push({ type: 'numbered_list_item', numbered_list_item: { rich_text: parseInline(numbered[1]) } });
      continue;
    }

    const quoteLine = /^>\s?(.*)$/.exec(trimmed);
    if (quoteLine) {
      flushPara();
      quote.push(quoteLine[1]);
      continue;
    }

    flushQuote();
    para.push(trimmed);
  }
  flushAll();
  return blocks;
}
