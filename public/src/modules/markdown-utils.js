// Markdown / 数学公式渲染工具（ESM owner）
//
// 本域是 escapeHtml 与 marked renderer 的唯一实现（原 markdown-bootstrap.js 的
// classic 实现并入于此，实现逐字保留）。装载相位按时序审计结论放在模块求值相：
// classic 相（加载期）没有任何 escapeHtml / renderer / marked.parse 触达点——
// classic 消费方只在函数体内调用（首屏渲染链由 modules/boot.js 在模块相触发），
// 因此这里注册的桥键在第一个消费点之前一定已经就位。

import { getCurrentLanguage } from './i18n-environment-state.js';
import { ClawToast } from './toast-notify.js';

const marked = window.marked;

/** HTML 转义：全库唯一实现。classic 消费方经 KernelState 桥键裸读，已迁移消费方 import。 */
function escapeHtml(text) {
  const str = String(text);
  const map = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  return str.replace(/[&<>"']/g, m => map[m]);
}

// ── marked renderer：全库唯一配置（代码块动作条 / 行内代码配色 / 数学与指南标签放行）──
const renderer = new marked.Renderer();
function renderMarkdownLink(href, title, label, options = {}) {
  const url = String(href || '');
  const titleAttr = title ? ' title="' + escapeHtml(title) + '"' : '';
  if (options.fileLinks === true && isExternalMarkdownLink(url)) {
    return '<a href="' + escapeHtml(url) + '"' + titleAttr + ' target="_blank" rel="noopener noreferrer">' + label + '</a>';
  }
  if (options.fileLinks === true && isMarkdownFileLink(url)) {
    const parsed = splitFileLink(url);
    if (parsed.path) {
      return '<a href="#" data-file-link="true" data-file-path="' + escapeHtml(parsed.path) + '"'
        + (parsed.line ? ' data-file-line="' + parsed.line + '"' : '') + '>' + label + '</a>';
    }
  }
  return '<a href="' + escapeHtml(url) + '"' + titleAttr + '>' + label + '</a>';
}

renderer.link = function(link) {
  const label = Array.isArray(link?.tokens) && this.parser
    ? this.parser.parseInline(link.tokens)
    : escapeHtml(link?.text || '');
  return renderMarkdownLink(link?.href, link?.title, label, this.options || {});
};
renderer.codespan = function(code) {
  const text = typeof code === 'string'
    ? code
    : (code && typeof code === 'object' && 'text' in code
      ? code.text
      : String(code ?? ''));
  return '<code class="inline-code-accent">' + escapeHtml(text) + '</code>';
};
renderer.code = function(code, langArg) {
  const obj = (code && typeof code === 'object' && 'text' in code) ? code : null;
  const text = obj ? String(obj.text ?? '') : String(code ?? '');
  const lang = String((obj ? obj.lang : langArg) ?? '').match(/\S+/)?.[0] || '';
  const codeText = text.replace(/\n$/, '') + '\n';
  let codeHtml = escapeHtml(codeText);
  if (lang && window.hljs.getLanguage(lang)) {
    try { codeHtml = window.hljs.highlight(codeText, { language: lang }).value; } catch (e) {}
  }
  const classAttr = lang ? ' class="language-' + escapeHtml(lang) + '"' : '';
  return '<div class="md-code-block"><pre><code' + classAttr + '>'
    + codeHtml
    + '</code></pre>'
    + '<div class="md-code-actions">'
    + '<button type="button" class="message-icon-action is-icon-copy" title="复制代码" data-action="markdown.copyCode"></button>'
    + '</div></div>\n';
};
// 图片：Markdown 渲染出的 <img> 统一挂 markdown.openImageZoom 动作（与消息附带
// 图片的大图层同一实现，见 openImageZoom）。点击走分发器，不用内联 onclick。
// 尺寸与居中由 CSS 决定（.markdown-body img），不在标签上写死——聊天、指南、
// 便签各面板的正文宽度不同。
renderer.image = function(token) {
  const href = String(token?.href || '');
  const title = token?.title ? ' title="' + escapeHtml(token.title) + '"' : '';
  return '<img src="' + escapeHtml(href) + '" alt="' + escapeHtml(token?.text || '') + '"' + title
    + ' data-action="markdown.openImageZoom" data-zoom-src="' + escapeHtml(href) + '"'
    + ' loading="lazy" decoding="async">';
};
renderer.html = function(token) {
  const raw = String(token?.raw || '');
  // 公式占位标签由 extractMathBlocks 生成、renderMarkdown 回填，形状固定（前后缀必须一致）
  if (/^<claw-(display|inline)-math\s+data-token="claw-\1-math-\d+">$/.test(raw) || /^<\/claw-(display|inline)-math>$/.test(raw)) return raw;
  if (/^<claw-guide-img data-token="guide-img-\d+">(?:<\/claw-guide-img>)?$/.test(raw) || raw === '</claw-guide-img>') return raw;
  if (/^<claw-guide-callout data-token="guide-callout-\d+">(?:<\/claw-guide-callout>)?$/.test(raw) || raw === '</claw-guide-callout>') return raw;
  if (/^<claw-guide-imgrow data-token="guide-imgrow-\d+">(?:<\/claw-guide-imgrow>)?$/.test(raw) || raw === '</claw-guide-imgrow>') return raw;
  return escapeHtml(raw);
};
marked.setOptions({ renderer, breaks: true });

// ── 公式摘出：在 marked 之前把公式换成占位标签，渲染后回填 KaTeX ──────
//
// 四种定界符对齐主流 AI 对话产品：$$…$$ 与 \[…\] 是块级，$…$ 与 \(…\) 是行内。
// 必须先于 marked 摘出：marked 会把 \( \) \[ \] 的反斜杠当转义吃掉、把公式里的
// * 和 _ 当强调、把 \\ 折成 \——行内公式经过 marked 就不再是原来的 LaTeX。
//
// $ 的配对约束对齐 Pandoc / remark-math，用来区分公式与货币符号：
//   - 开 $ 后不能紧跟空白，闭 $ 前不能是空白，内容非空（"$ x $" 不是公式）
//   - 闭 $ 后不能紧跟数字（"花 $5 剩 $10" 不会配成公式）
//   - 一对 $ 不跨空行（不跨段落）；\(...\) 同样不跨空行
// 代码不受影响：围栏代码块整段跳过，行内代码（反引号）区域跳过。
// 未闭合的定界符按普通文本保留（流式输出中途的状态），不影响同段其他公式。
// 缩进代码块（4 空格）不识别：模型输出都用围栏，不值得为此加一套缩进解析。
const FENCE_SPLIT = /(```[\s\S]*?```|~~~[\s\S]*?~~~)/;
const INLINE_CODE_SPLIT = /(`+)(?:(?!\n\n)[\s\S])*?\1(?!`)/g;
const MATH_DELIMITER = /\\\[|\\\(|\$\$|\$/g;

export function extractMathBlocks(text) {
  const source = String(text ?? '');
  const blocks = [];
  const markdown = source.split(FENCE_SPLIT).map((segment) => {
    if (!segment) return '';
    if (segment.startsWith('```') || segment.startsWith('~~~')) return segment;
    let output = '';
    let cursor = 0;
    for (const code of segment.matchAll(INLINE_CODE_SPLIT)) {
      output += extractFromPlain(segment.slice(cursor, code.index)) + code[0];
      cursor = code.index + code[0].length;
    }
    return output + extractFromPlain(segment.slice(cursor));
  }).join('');
  return { markdown, blocks };

  /** 在不含代码的文本片段里按出现顺序摘出公式；返回替换后的文本。 */
  function extractFromPlain(plain) {
    let output = '';
    let cursor = 0;
    const search = new RegExp(MATH_DELIMITER.source, 'g');
    for (let match = search.exec(plain); match; match = search.exec(plain)) {
      if (match.index < cursor) continue;
      if (plain[match.index - 1] === '\\') continue; // \$ 转义，不是定界符
      const paired = pairDelimiter(plain, match.index, match[0]);
      if (!paired) continue; // 未闭合：定界符留在原文里，继续找下一个
      const display = match[0] === '$$' || match[0] === '\\[';
      const token = `claw-${display ? 'display' : 'inline'}-math-${blocks.length}`;
      blocks.push({ token, latex: paired.latex, display });
      output += plain.slice(cursor, match.index);
      output += display
        ? `\n\n<claw-display-math data-token="${token}"></claw-display-math>\n\n`
        : `<claw-inline-math data-token="${token}"></claw-inline-math>`;
      cursor = paired.end;
      search.lastIndex = cursor;
    }
    return output + plain.slice(cursor);
  }

  /** 从 index 处的定界符找配对的闭合，返回 { latex, end }；不配对返回 null。 */
  function pairDelimiter(plain, index, opener) {
    if (opener === '$$' || opener === '\\[') {
      const close = plain.indexOf(opener === '$$' ? '$$' : '\\]', index + 2);
      const latex = close === -1 ? '' : plain.slice(index + 2, close).trim();
      return latex ? { latex, end: close + 2 } : null;
    }
    if (opener === '\\(') {
      const close = plain.indexOf('\\)', index + 2);
      const latex = close === -1 ? '' : plain.slice(index + 2, close).trim();
      return latex && !latex.includes('\n\n') ? { latex, end: close + 2 } : null;
    }
    // 单个 $：Pandoc 配对规则。闭 $ 不合法时整对作废，这个 $ 之后按新的开 $ 候选评估。
    if (/\s/.test(plain[index + 1] ?? '')) return null;
    for (let candidate = plain.indexOf('$', index + 1); candidate !== -1; candidate = plain.indexOf('$', candidate + 1)) {
      const latex = plain.slice(index + 1, candidate).trim();
      if (!latex || latex.includes('\n\n')) return null;
      if (/\s/.test(plain[candidate - 1]) || /\d/.test(plain[candidate + 1] ?? '')) return null;
      return { latex, end: candidate + 1 };
    }
    return null;
  }
}

// ── 本地图片路径改写：Markdown 图片指向 Claw 主机本地文件 ──────────
//
// 浏览器拿不到 Agent 主机的磁盘路径：![图](D:\work\out.png)、![图](/home/me/a.png)
// 或相对路径 ![图](out.png) 直接交给 marked 后浏览器取不到（Windows 反斜杠还会先被
// marked 当转义吃掉、带空格的路径解析不成图片）。这里在 marked 之前识别图片语法，
// 把本地路径改写成同源路由 /protoclaw/local-image?path=...（相对路径附 base=会话
// 工作目录，由服务端 path.resolve 解析），由服务端读文件返回；http(s) 外链、
// data:/blob: 以及 /protoclaw/、/r/ 这类应用自有路由保持原样。
// 围栏代码块与行内代码不处理（与数学公式摘出同一套跳法）；不限制可读目录。
const LOCAL_IMAGE_ROUTE = '/protoclaw/local-image';
const LOCAL_IMAGE_RESERVED_PREFIXES = ['/protoclaw/', '/r/'];
const MARKDOWN_IMAGE_PATTERN = /!\[([^\]]*)\]\(((?:[^()\n]|\([^()\n]*\))*)\)/g;

function parseFileUrlPath(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'file:') return '';
    if (url.hostname && url.hostname !== 'localhost') return '';
    let pathname = decodeURIComponent(url.pathname);
    if (/^\/[A-Za-z]:\//.test(pathname)) pathname = pathname.slice(1);
    return pathname;
  } catch {
    return '';
  }
}

/**
 * 判断图片地址是否指向 Claw 主机本地文件。
 * 命中返回 { path, baseDir? }（相对路径带 baseDir）；外链、data:/blob:、应用自有
 * 路由与无法解析的地址返回 null。
 */
export function resolveLocalImageTarget(src, baseDir = '') {
  const value = String(src ?? '').trim();
  if (!value) return null;
  if (value.startsWith('//')) return null;
  if (/^file:\/\//i.test(value)) {
    const filePath = parseFileUrlPath(value);
    return filePath ? { path: filePath } : null;
  }
  if (/^[A-Za-z]:[\\/]/.test(value)) return { path: value };
  if (/^\\\\[^\\]+\\/.test(value)) return { path: value };
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return null;
  if (value.startsWith('/')) {
    if (LOCAL_IMAGE_RESERVED_PREFIXES.some((prefix) => value.startsWith(prefix))) return null;
    return { path: value };
  }
  const base = String(baseDir ?? '').trim();
  return base ? { path: value, baseDir: base } : null;
}

export function buildLocalImageUrl(target) {
  const query = `path=${encodeURIComponent(target.path)}`;
  return target.baseDir
    ? `${LOCAL_IMAGE_ROUTE}?${query}&base=${encodeURIComponent(target.baseDir)}`
    : `${LOCAL_IMAGE_ROUTE}?${query}`;
}

/** ![alt](dest "title") 的括号内容拆成 { dest, rest }；支持尖括号包裹与带空格路径。 */
function splitImageDestination(raw) {
  const text = String(raw ?? '').trim();
  if (text.startsWith('<')) {
    const close = text.indexOf('>');
    if (close !== -1) return { dest: text.slice(1, close), rest: text.slice(close + 1) };
  }
  const titled = text.match(/^(.*?)(\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))$/);
  if (titled && titled[1]) return { dest: titled[1].trim(), rest: titled[2] };
  return { dest: text, rest: '' };
}

function rewriteImageSyntax(plain, baseDir) {
  return plain.replace(MARKDOWN_IMAGE_PATTERN, (match, alt, rawDest, offset) => {
    if (plain[offset - 1] === '\\') return match; // \![…] 转义，不是图片
    const { dest, rest } = splitImageDestination(rawDest);
    const target = resolveLocalImageTarget(dest, baseDir);
    if (!target) return match;
    return `![${alt}](${buildLocalImageUrl(target)}${rest})`;
  });
}

/** 把 Markdown 中指向本机文件的图片地址改写为 /protoclaw/local-image 路由地址。 */
export function rewriteLocalImages(text, options = {}) {
  const source = String(text ?? '');
  const baseDir = String(options.localImageBaseDir ?? '').trim();
  return source.split(FENCE_SPLIT).map((segment) => {
    if (!segment) return '';
    if (segment.startsWith('```') || segment.startsWith('~~~')) return segment;
    let output = '';
    let cursor = 0;
    for (const code of segment.matchAll(INLINE_CODE_SPLIT)) {
      output += rewriteImageSyntax(segment.slice(cursor, code.index), baseDir) + code[0];
      cursor = code.index + code[0].length;
    }
    return output + rewriteImageSyntax(segment.slice(cursor), baseDir);
  }).join('');
}

// ── YAML frontmatter（SKILL.md 等文档开头的元数据）────────────────
// marked 会把开头的 `---` 解析成 <hr>，再把 name/description 并进一个
// <h2>（breaks:true 时中间还夹 <br>）：阅读页上表现为一条无意义分隔线
// 加一个巨型标题，属性内容被淹没。这里在渲染前摘出 frontmatter，改为
// 键值卡片，正文仍走 marked。
// 只认文档开头、且块内确有 YAML 键行的 `---`——普通文档开头的分隔线
// 不能被吞掉（looksLikeFrontmatterBlock 负责这条判定）。
// 与 server/conversation-renderer.js 的同名逻辑同源，改动需两侧同步。
const FRONTMATTER_MAX_LINES = 80;
const FRONTMATTER_MAX_CHARS = 8000;

/** 块内是否像 YAML：至少一个顶层键行，且没有散文行。 */
export function looksLikeFrontmatterBlock(lines) {
  let keyCount = 0;
  for (const raw of lines) {
    const text = String(raw);
    if (!text.trim() || /^\s*#/.test(text)) continue;
    if (/^\s/.test(text)) continue; // 缩进续行 / 嵌套映射
    if (/^[A-Za-z0-9_][A-Za-z0-9_.-]*\s*:(\s|$)/.test(text)) { keyCount++; continue; }
    if (/^-(\s|$)/.test(text)) continue; // 顶层列表项
    return false;
  }
  return keyCount > 0;
}

export function unquoteYamlValue(value) {
  const text = String(value || '').trim();
  const quoted = text.match(/^(['"])([\s\S]*)\1$/);
  return quoted ? quoted[2] : text;
}

/**
 * YAML 片段 → [{ key, value }]。顶层的键值行开新行，缩进续行与列表项
 * 追加到上一个值（`>` 折叠成空格，`|` 保留换行）。只求呈现可用，不做
 * 完整 YAML 解析。
 */
export function parseFrontmatterRows(lines) {
  const rows = [];
  let current = null;
  const append = (text) => {
    if (!current || !text) return;
    current.value = current.value ? current.value + (current.folded ? ' ' : '\n') + text : text;
  };
  for (const raw of lines) {
    const text = String(raw).replace(/\s+$/, '');
    if (!text.trim()) continue;
    const keyMatch = /^\s/.test(text)
      ? null
      : text.match(/^([A-Za-z0-9_][A-Za-z0-9_.-]*)\s*:\s*([\s\S]*)$/);
    if (!keyMatch) {
      append(text.trim());
      continue;
    }
    let value = keyMatch[2].trim();
    const folded = /^>(?:[+-])?$/.test(value);
    if (folded || /^\|(?:[+-])?$/.test(value)) value = '';
    current = { key: keyMatch[1], value: unquoteYamlValue(value), folded };
    rows.push(current);
  }
  return rows.filter((row) => row.key);
}

/**
 * 摘出文档开头的 YAML frontmatter。
 * 命中返回 { rows, head, body }：head 为原文中的 frontmatter 切片（含收尾
 * 分隔行与换行），body 为之后正文——两者拼回即原文，分块重组不失真。
 * 未命中返回 null。
 */
export function splitMarkdownFrontmatter(text) {
  const source = String(text ?? '').replace(/^\uFEFF/, '');
  // 允许文档开头有空行；只认第一条 `---` 起始、由 `---`/`...` 收尾的块。
  const match = source.match(/^(?:[ \t]*\r?\n)*---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/);
  if (!match) return null;
  const block = match[1];
  if (block.length > FRONTMATTER_MAX_CHARS) return null;
  const blockLines = block.split(/\r?\n/);
  if (blockLines.length > FRONTMATTER_MAX_LINES) return null;
  if (!looksLikeFrontmatterBlock(blockLines)) return null;
  const head = source.slice(0, match[0].length);
  return {
    rows: parseFrontmatterRows(blockLines),
    head,
    body: source.slice(match[0].length),
  };
}

/** 键值卡片：键走次级色，值按行内 markdown 渲染（描述里的反引号、链接可用）。 */
export function renderFrontmatterHtml(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return '';
  const body = rows.map(({ key, value }) => '<div class="md-frontmatter-row">'
    + '<span class="md-frontmatter-key">' + escapeHtml(key) + '</span>'
    + '<span class="md-frontmatter-value">' + renderFrontmatterValue(value) + '</span>'
    + '</div>').join('');
  return '<div class="md-frontmatter">' + body + '</div>\n';
}

/** 值渲染走 marked 的行内解析（沿用同一 renderer，行内 HTML 仍被转义）。 */
export function renderFrontmatterValue(value) {
  if (!value) return '';
  if (typeof marked.parseInline !== 'function') return escapeHtml(value);
  return marked.parseInline(value);
}

/** 单条 LaTeX → KaTeX HTML。KaTeX 未就绪或渲染失败时回退为转义原文，保留可判别的标记。 */
export function renderMathLatex(latex, displayMode = true) {
  if (window.katex?.renderToString) {
    try {
      return window.katex.renderToString(latex, {
        displayMode,
        throwOnError: false,
        strict: 'ignore',
        output: 'htmlAndMathml',
      });
    } catch (error) {
      console.warn('Math render failed:', error);
    }
  }
  return `<span class="math-render-fallback">${escapeHtml(latex)}</span>`;
}

// ── Markdown 块级切分与重组（memo 便签就地编辑）──────────────────
// marked.lexer 的顶层 token.raw 即原文切片，拼接无损（保真性由
// test/frontend-markdown-blocks.test.js 用真实 marked 锚定）。space
// token（块间空行）不是可编辑块：渲染时跳过，重组时原样保留。

/** 整篇 markdown → 顶层块数组 [{ raw, type }]。raw 是该块的原文切片。 */
export function splitMarkdownBlocks(text) {
  const frontmatter = splitMarkdownFrontmatter(text);
  if (!frontmatter) {
    return marked.lexer(String(text ?? '')).map((token) => ({
      raw: token.raw,
      type: token.type,
    }));
  }
  // frontmatter 单列一块：raw 是原文切片（拼回无损），类型独立，渲染时走
  // 键值卡片，不会被 marked 误判成 hr + heading。
  return [
    { raw: frontmatter.head, type: 'frontmatter', rows: frontmatter.rows },
    ...splitMarkdownBlocks(frontmatter.body),
  ];
}

/** space token（块间空行）不是可编辑块，其余（标题/段落/列表/代码块/表格/引用/分隔线…）都是。 */
export function isEditableMarkdownBlock(block) {
  return Boolean(block) && block.type !== 'space';
}

/** 块数组 → 整篇源码。与 splitMarkdownBlocks 互逆。 */
export function joinMarkdownBlocks(blocks) {
  return (Array.isArray(blocks) ? blocks : []).map((block) => block.raw).join('');
}

/**
 * 把整篇源码中第 blockIndex 个 token（splitMarkdownBlocks 返回数组的
 * 下标，含 space 段）的原文切片替换为 newRaw，返回新整篇源码。
 * newRaw 为空白时表示删除该块：同时吞并相邻一个 space 段，防止反复
 * 清块让空行在文件里累积。越界下标原样返回。
 */
export function replaceMarkdownBlock(text, blockIndex, newRaw) {
  const source = String(text ?? '');
  const blocks = splitMarkdownBlocks(source);
  if (!Number.isInteger(blockIndex) || blockIndex < 0 || blockIndex >= blocks.length) {
    return source;
  }
  const next = String(newRaw ?? '');
  if (next.trim()) {
    blocks[blockIndex] = { ...blocks[blockIndex], raw: next };
    return joinMarkdownBlocks(blocks);
  }
  blocks.splice(blockIndex, 1);
  const following = blocks[blockIndex];
  const preceding = blocks[blockIndex - 1];
  if (following && following.type === 'space') blocks.splice(blockIndex, 1);
  else if (preceding && preceding.type === 'space') blocks.splice(blockIndex - 1, 1);
  return joinMarkdownBlocks(blocks);
}

function decodeHtmlEntities(value) {
  const textarea = document.createElement('textarea');
  textarea.innerHTML = value;
  return textarea.value;
}

function isExternalMarkdownLink(href) {
  const value = href.toLowerCase();
  return value.startsWith('http:') || value.startsWith('https:') || value.startsWith('mailto:')
    || value.startsWith('tel:') || value.startsWith('//');
}

function isMarkdownFileLink(href) {
  const value = href.toLowerCase();
  if (isExternalMarkdownLink(href) || value.startsWith('data:') || value.startsWith('javascript:')) return false;
  if (/^[A-Za-z]:[\\/]/.test(href)) return true;
  if (/^[a-z][a-z0-9+.-]*:/i.test(href) && !value.startsWith('file://')) return false;
  const cleanPath = href.split(/[?#]/, 1)[0];
  return value.startsWith('file://') || /[.][^/]+$/.test(cleanPath);
}

function splitFileLink(href) {
  let target = href;
  if (target.toLowerCase().startsWith('file://')) {
    try {
      const url = new URL(target);
      if (url.hostname && url.hostname !== 'localhost') return { path: '', line: undefined };
      target = decodeURIComponent(url.pathname);
      if (/^\/[A-Za-z]:\//.test(target)) target = target.slice(1);
      if (url.hash) target += url.hash;
    } catch {}
  }
  const fragmentLine = target.match(/#L(\d+)$/i)?.[1];
  const withoutFragment = target.replace(/#L\d+$/i, '');
  const clean = withoutFragment.split(/[?#]/, 1)[0];
  const match = clean.match(/^(.*):(\d+)(?::\d+)?$/);
  const rawPath = match?.[1] || clean;
  return {
    path: rawPath.replaceAll('\\', '/').replace(/^\.\//, ''),
    line: fragmentLine ? Number(fragmentLine) : (match?.[2] ? Number(match[2]) : undefined),
  };
}

export function renderMarkdown(text, options = {}) {
  // Renderer hooks are attached by the classic first-paint bootstrap. This is
  // the same renderer instance; the module provides the remaining pipeline.
  // frontmatter 必须在 marked 之前摘出：否则开头 `---` 被当成分隔线、
  // name/description 被并成一个大标题（SKILL.md 阅读页的典型表现）。
  const frontmatter = splitMarkdownFrontmatter(text);
  const source = frontmatter ? frontmatter.body : text;
  const { markdown: mathMarkdown, blocks } = extractMathBlocks(source);
  const markdown = rewriteLocalImages(mathMarkdown, options);
  let html;
  if (options.fileLinks === true || options.renderFence) {
    const localRenderer = new marked.Renderer();
    Object.assign(localRenderer, renderer);
    if (options.fileLinks === true) localRenderer.link = function(link) {
      const label = Array.isArray(link?.tokens) && this.parser
        ? this.parser.parseInline(link.tokens)
        : escapeHtml(link?.text || '');
      return renderMarkdownLink(link?.href, link?.title, label, options);
    };
    if (options.renderFence) localRenderer.code = function(token) {
      const renderCode = () => renderer.code.call(this, token);
      return options.renderFence(token, renderCode) ?? renderCode();
    };
    html = new marked.Parser({ renderer: localRenderer }).parse(marked.lexer(markdown));
  } else {
    html = marked.parse(markdown);
  }
  blocks.forEach(({ token, latex, display }) => {
    if (!display) {
      // 行内公式夹在段落文本中间，marked 原样放行占位标签，直接按字符串回填
      html = html.replaceAll(`<claw-inline-math data-token="${token}"></claw-inline-math>`, renderMathLatex(latex, false));
      return;
    }
    const rendered = `<div class="katex-display-block">${renderMathLatex(latex, true)}</div>`;
    const tagPattern = new RegExp(`<claw-display-math\\s+data-token="${token}"><\\/claw-display-math>`, 'g');
    const wrappedTagPattern = new RegExp(`<p><claw-display-math\\s+data-token="${token}"><\\/claw-display-math><\\/p>`, 'g');
    html = html.replace(wrappedTagPattern, rendered);
    html = html.replace(tagPattern, rendered);
  });
  return renderFrontmatterHtml(frontmatter?.rows) + wrapMarkdownTables(html);
}

// marked 输出的表格不嵌套，非贪婪标签配对即可安全包裹。
// 布局契约见 components.css：block 承载 is-wide 突破与底部留白（含右下角
// 动作条），wrap 负责横向滚动、圆角裁剪、外边距与右缘渐隐，
// table 完整展开（列不被压扁）。动作条放 block 不放 wrap：
// 渐隐 mask 与横向滚动都只作用于 wrap，按钮不参与滚动、不被渐隐。
// 表格动作条图标与消息 meta 行同源：空按钮 + CSS mask 伪元素绘制
// （见 components.css 的 .message-icon-action::before），零图标 DOM 节点。
function wrapMarkdownTables(html) {
  return html
    .replace(/<table>/g, '<div class="md-table-block"><div class="md-table-wrap"><table>')
    .replace(/<\/table>/g, '</table></div>'
      + '<div class="md-table-actions">'
      + '<button type="button" class="message-icon-action is-icon-copy" title="复制表格" data-action="markdown.copyTable"></button>'
      + '<button type="button" class="message-icon-action is-icon-expand" title="放大查看" data-action="markdown.openTableZoom"></button>'
      + '</div></div>');
}

// ── 表格布局状态：双缘渐隐（左端隐右缘、中间两端、右端隐左缘）───
// 状态判定基于滚动容器 scroller：普通管线是 wrapper 自身；
// 主对话 is-wide 升级结构后是 .md-table-scrollbar（见下）。
function computeMarkdownTableFadeState(wrap, scroller) {
  // 窗口化隐藏的行宽高为 0，读到的是假溢出，保留原状态
  if (wrap.offsetWidth === 0) return null;
  const s = scroller || wrap;
  const maxScroll = s.scrollWidth - s.clientWidth;
  const overflow = maxScroll > 1;
  return {
    overflow,
    atStart: overflow && s.scrollLeft <= 1,
    atEnd: !overflow || maxScroll - s.scrollLeft <= 1,
  };
}

function applyMarkdownTableFadeState(wrap, state) {
  if (!state) return;
  wrap.classList.toggle('is-overflow', state.overflow);
  wrap.classList.toggle('at-scroll-start', state.atStart);
  wrap.classList.toggle('at-scroll-end', state.atEnd);
}

function updateMarkdownTableFadeState(wrap, scroller) {
  applyMarkdownTableFadeState(wrap, computeMarkdownTableFadeState(wrap, scroller));
}

// ── 主对话宽表升级：滚动条与表格分层 ─────────────────────────
// table 移交 transform 驱动（合成器属性，滚动热路径零 reflow），
// 滚动条由独立的 8px 高 .md-table-scrollbar 承载，margin-left 隔开
// 左侧突破区——滚动条左端永远与正文文本对齐，不伸进留白区；
// 表格左移溢出 wrapper 的部分由 overflow:hidden 裁剪 + 外层渐隐 mask。
//
// 只建结构与滚动同步函数，不测宽也不写宽：初始升级由 enhanceMarkdownTables
// 按阶段统一「读完再写」，其余时点（滚动 / resize）再各自 sync。
function attachWideTableScroller(wrap) {
  const table = wrap.querySelector(':scope > table');
  if (!table || wrap.querySelector(':scope > .md-table-scrollbar')) return null;
  const scrollbar = document.createElement('div');
  scrollbar.className = 'md-table-scrollbar';
  const ghost = document.createElement('div');
  ghost.className = 'md-table-scrollbar-ghost';
  scrollbar.appendChild(ghost);
  wrap.appendChild(scrollbar);
  const sync = () => {
    ghost.style.width = table.offsetWidth + 'px';
    table.style.transform = scrollbar.scrollLeft > 0 ? `translateX(${-scrollbar.scrollLeft}px)` : '';
    // 块宽贴合表格实际宽度（不超过可用突破区宽）：block 恒定撑满可用宽
    // 是空置玻璃区与按钮漂移的根源。不能用 CSS width:fit-content——
    // 内在尺寸公式 fit-content ≥ min-content，而表格 width:max-content 使
    // min-content 恒为表全宽，已实测失效；resize 由 bleed ResizeObserver
    // 驱动本函数自动跟随
    const block = wrap.parentElement;
    if (block?.classList?.contains('md-table-block')) {
      const avail = (block.parentElement?.clientWidth || 0) + _currentBleed * 2;
      block.style.width = Math.min(_currentBleed + table.offsetWidth, avail) + 'px';
    }
  };
  wrap._tableScrollSync = sync;
  scrollbar.addEventListener('scroll', () => {
    sync();
    updateMarkdownTableFadeState(wrap, scrollbar);
  }, { passive: true });
  return { wrap, table, block: wrap.parentElement, ghost, scrollbar };
}

function upgradeWideTable(wrap) {
  const entry = attachWideTableScroller(wrap);
  if (!entry) return;
  entry.wrap._tableScrollSync();
  updateMarkdownTableFadeState(wrap, entry.scrollbar);
}

function enhanceMarkdownTables(root) {
  const wraps = root?.matches?.('.md-table-wrap')
    ? [root]
    : Array.from(root?.querySelectorAll?.('.md-table-wrap') || []);
  const pending = [];
  wraps.forEach((wrap) => {
    if (wrap.dataset.tableEnhanced === 'true') return;
    if (wrap.offsetWidth === 0) return;
    pending.push(wrap);
  });
  if (pending.length === 0) return;
  // 先集中读尺寸再集中写类名：classList 变更会失效布局缓存，
  // 读写交错会让每个表格各触发一次 reflow
  const states = pending.map((wrap) => {
    const maxScroll = wrap.scrollWidth - wrap.clientWidth;
    const overflow = maxScroll > 1;
    return { wrap, overflow };
  });
  // 宽表升级后的表宽 / 块宽 / 渐隐态都依赖 is-wide 生效后的布局：逐表
  // 「写类 → 测宽 → 写宽 → 测渐隐」会让每张表之间互相强制整树重排
  // （13 张表的会话实测多出十来次）。按阶段批处理：先写完结构，再统一
  // 测宽，写宽后再统一测渐隐，读写各落定一次。
  const wideEntries = [];
  states.forEach(({ wrap, overflow }) => {
    wrap.dataset.tableEnhanced = 'true';
    if (overflow && wrap.closest('.message-row')) {
      // 主对话宽表：升级为"transform 表格 + 独立滚动条"结构；
      // is-wide 挂在 block（承载双侧突破与动作条），wrap 的渐隐状态类不变
      const block = wrap.closest('.md-table-block');
      if (block) block.classList.add('is-wide');
      const entry = attachWideTableScroller(wrap);
      if (entry) wideEntries.push(entry);
    } else {
      // wrapper 自身滚动
      wrap.classList.toggle('is-overflow', overflow);
      wrap.addEventListener('scroll', () => {
        updateMarkdownTableFadeState(wrap);
      }, { passive: true });
    }
  });
  // 读：is-wide 与滚动条结构就位后的表宽 / 可用突破宽
  const measured = wideEntries.map(({ table, block }) => ({
    tableWidth: table.offsetWidth,
    avail: (block?.parentElement?.clientWidth || 0) + _currentBleed * 2,
  }));
  // 写：幽灵条宽与块宽（与 sync 同式；初始 scrollLeft 为 0，无需 transform）
  wideEntries.forEach(({ ghost, block }, i) => {
    ghost.style.width = measured[i].tableWidth + 'px';
    if (block?.classList?.contains('md-table-block')) {
      block.style.width = Math.min(_currentBleed + measured[i].tableWidth, measured[i].avail) + 'px';
    }
  });
  // 读后写：渐隐态（宽表读滚动条容器，普通表读 wrapper 自身）
  const fadeStates = states.map(({ wrap }) => computeMarkdownTableFadeState(wrap, wrap.querySelector(':scope > .md-table-scrollbar')));
  states.forEach(({ wrap }, i) => applyMarkdownTableFadeState(wrap, fadeStates[i]));
}

// ── 表格动作条：复制 / 放大 ──────────────────────────────────────

// DOM 表格 → Markdown 文本（首行为表头，紧随分隔行；竖线转义、换行压平）
function tableToMarkdown(table) {
  const rows = Array.from(table?.rows || []);
  const lines = [];
  rows.forEach((row, i) => {
    const cells = Array.from(row.cells).map((cell) => {
      return (cell.textContent || '').trim().replace(/\|/g, '\\|').replace(/\s*\n\s*/g, ' ');
    });
    if (cells.length === 0) return;
    lines.push('| ' + cells.join(' | ') + ' |');
    if (i === 0) lines.push('| ' + cells.map(() => '---').join(' | ') + ' |');
  });
  return lines.join('\n');
}

function findTableFromActionButton(btn) {
  return btn?.closest('.md-table-block')?.querySelector('table') || null;
}

// 复制表格为 Markdown（剪贴板模式对齐 chat-renderer.js 的 copyMessageContent；
// 已收敛为模块级：全仓无其他消费面，动作经 markdown.copyTable 触发）
const copyMarkdownTable = async function(btn) {
  const table = findTableFromActionButton(btn);
  const text = table ? tableToMarkdown(table) : '';
  if (!text) return;
  let ok = false;
  if (window.navigator?.clipboard && window.isSecureContext) {
    try { await window.navigator.clipboard.writeText(text); ok = true; } catch (e) { ok = false; }
  }
  if (!ok) {
    // 非安全上下文回退（如局域网 IP 访问 UI）
    try {
      let ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      ok = document.execCommand('copy');
      document.body.removeChild(ta);
    } catch (e) { ok = false; }
  }
  if (!ok) {
    const isZh = getCurrentLanguage() === 'zh';
    ClawToast.show({ id: 'md-table-copy', status: 'error', title: isZh ? '复制失败' : 'Failed to copy table' });
    return;
  }
  if (btn) {
    btn.classList.add('copied');
    if (btn._copyResetTimer) clearTimeout(btn._copyResetTimer);
    btn._copyResetTimer = setTimeout(function() {
      btn.classList.remove('copied');
    }, 1200);
  }
};

// 表格放大查看（lightbox 交互对齐 chat-renderer.js 的 openImageZoom：
// 点背景关闭、Esc 关闭；面板 overflow:auto 长表上下滚动，长列上限放宽；
// 已收敛为模块级：全仓无其他消费面，动作经 markdown.openTableZoom 触发）
const openTableZoom = function(btn) {
  const table = findTableFromActionButton(btn);
  if (!table) return;

  let existing = document.getElementById('md-table-zoom-overlay');
  if (existing) existing.remove();

  let overlay = document.createElement('div');
  overlay.id = 'md-table-zoom-overlay';
  overlay.className = 'md-table-zoom-overlay';

  // markdown-body 上下文让克隆表格直接继承表格样式（背景/斑马纹/主题自适应）
  let panel = document.createElement('div');
  panel.className = 'markdown-body md-table-zoom-panel';
  const zoomTable = table.cloneNode(true);
  // cloneNode(true) 连带复制 inline style：is-wide 表格在流内被横向拖动后，
  // _tableScrollSync 把 translateX 挂在 table 上，克隆进面板会继承位移
  // （面板 CSS 只覆盖 width/table-layout，管不到 transform）——放大态复位
  zoomTable.style.transform = '';
  panel.appendChild(zoomTable);
  panel.onclick = function(e) { e.stopPropagation(); };
  overlay.appendChild(panel);

  let onKey = function(e) {
    if (e.key === 'Escape') close();
  };
  let close = function() {
    document.removeEventListener('keydown', onKey);
    overlay.remove();
  };
  overlay.onclick = close;
  document.addEventListener('keydown', onKey);

  document.body.appendChild(overlay);
};

// 图片放大查看（消息附带图片与 Markdown 图片共用这一份实现：chat-renderer 的
// chat.openImageZoom 经 ClawFW 转调到这里）。点背景关闭、Esc 关闭；滚轮缩放
// 1x 为适配尺寸，放大上限 8x、缩小下限 0.2x。样式 .image-zoom-overlay 在 components.css。
const openImageZoom = function(src) {
  const url = String(src || '');
  if (!url) return;
  let existing = document.getElementById('image-zoom-overlay');
  if (existing) existing.remove();

  const overlay = document.createElement('div');
  overlay.id = 'image-zoom-overlay';
  overlay.className = 'image-zoom-overlay';

  const img = document.createElement('img');
  img.src = url;
  img.onclick = function(e) { e.stopPropagation(); };
  overlay.appendChild(img);

  let scale = 1;
  overlay.addEventListener('wheel', function(e) {
    e.preventDefault();
    scale = Math.min(8, Math.max(0.2, scale * (e.deltaY < 0 ? 1.1 : 0.9)));
    img.style.transform = 'scale(' + scale + ')';
  }, { passive: false });

  const onKey = function(e) {
    if (e.key === 'Escape') close();
  };
  const close = function() {
    document.removeEventListener('keydown', onKey);
    overlay.remove();
  };
  overlay.onclick = close;
  document.addEventListener('keydown', onKey);

  document.body.appendChild(overlay);
};

// ── 代码块动作条：复制 ────────────────────────────────────────────

// 复制代码块原文（hljs 高亮 span 不改变 textContent，读出的即源码原文；
// 剪贴板模式对齐 copyMarkdownTable；已收敛为模块级：全仓无其他消费面，
// 动作经 markdown.copyCode 触发）
const copyMarkdownCode = async function(btn) {
  const code = btn?.closest('.md-code-block')?.querySelector('code');
  // 去掉 renderer 统一补的尾部换行，复制内容与源码一致
  const text = code ? code.textContent.replace(/\n+$/, '') : '';
  if (!text) return;
  let ok = false;
  if (window.navigator?.clipboard && window.isSecureContext) {
    try { await window.navigator.clipboard.writeText(text); ok = true; } catch (e) { ok = false; }
  }
  if (!ok) {
    // 非安全上下文回退（如局域网 IP 访问 UI）
    try {
      let ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      ok = document.execCommand('copy');
      document.body.removeChild(ta);
    } catch (e) { ok = false; }
  }
  if (!ok) {
    const isZh = getCurrentLanguage() === 'zh';
    ClawToast.show({ id: 'md-code-copy', status: 'error', title: isZh ? '复制失败' : 'Failed to copy code' });
    return;
  }
  if (btn) {
    btn.classList.add('copied');
    if (btn._copyResetTimer) clearTimeout(btn._copyResetTimer);
    btn._copyResetTimer = setTimeout(function() {
      btn.classList.remove('copied');
    }, 1200);
  }
};

// ── 主对话表格的右侧突破宽度（--md-table-bleed）────────────────
// .message-row 有 max-width:800px 居中，两侧留白随窗口变化；溢出表格
// 向右吃掉右侧留白（锚定 #chat-container 内容区右缘，不会超出屏幕）。
// 变量只在 .message-row 作用域的 CSS 规则里消费，其他管线不受影响。
const CHAT_ROW_MAX_WIDTH_PX = 800; // 与 components.css 的 .message-row max-width 保持一致
let _currentBleed = 0; // 渐隐判定读取（左缘何时开始裁内容）；CSS 变量读取昂贵，滚动热路径不能用

function refreshMarkdownTableBleed() {
  const chat = document.getElementById('chat-container');
  if (!chat) return;
  const style = getComputedStyle(chat);
  const contentWidth = chat.clientWidth
    - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
  _currentBleed = Math.max(0, (contentWidth - CHAT_ROW_MAX_WIDTH_PX) / 2);
  document.documentElement.style.setProperty('--md-table-bleed', _currentBleed + 'px');
}

function initMarkdownTableBleedObserver() {
  if (typeof ResizeObserver === 'undefined') return;
  const chat = document.getElementById('chat-container');
  if (!chat || chat.dataset.tableBleedObserved === 'true') return;
  chat.dataset.tableBleedObserved = 'true';
  let raf = 0;
  new ResizeObserver(() => {
    cancelAnimationFrame(raf);
    raf = requestAnimationFrame(() => {
      refreshMarkdownTableBleed();
      // bleed / 列宽变化后同步升级结构的 ghost 宽度、transform 与渐隐状态
      document.querySelectorAll('.md-table-wrap').forEach((wrap) => {
        if (wrap._tableScrollSync) {
          wrap._tableScrollSync();
          updateMarkdownTableFadeState(wrap, wrap.querySelector(':scope > .md-table-scrollbar'));
        } else {
          updateMarkdownTableFadeState(wrap);
        }
      });
    });
  }).observe(chat);
}

// KaTeX auto-render 兜底，只给未经 renderMarkdown 的内容处理 $$…$$、\[…\]、\(…\)。
// $…$ 不在这里处理：合法的行内公式已由 extractMathBlocks 在 marked 之前摘出，
// 留到这里的 $ 都是货币符号之类的普通文本，按公式渲染反而出错。
function enhanceMathInElement(root) {
  if (!root || typeof window.renderMathInElement !== 'function') {
    return;
  }

  const markdownRoots = root.matches?.('.markdown-body')
    ? [root]
    : Array.from(root.querySelectorAll?.('.markdown-body') || []);

  markdownRoots.forEach((element) => {
    if (!element || element.dataset.mathEnhanced === 'true') {
      return;
    }
    try {
      window.renderMathInElement(element, {
        delimiters: [
          { left: '$$', right: '$$', display: true },
          { left: '\\[', right: '\\]', display: true },
          { left: '\\(', right: '\\)', display: false },
        ],
        throwOnError: false,
        strict: 'ignore',
        output: 'htmlAndMathml',
        ignoredTags: ['script', 'noscript', 'style', 'textarea', 'pre', 'code'],
        ignoredClasses: ['katex'],
      });
      element.dataset.mathEnhanced = 'true';
    } catch (error) {
      console.warn('Math render failed:', error);
    }
  });
}

// 桥键只留仍有未迁移消费方的键：escapeHtml 的 classic 裸读消费方尚未收敛
// （app-core / app-ui / app-main / sidebar-render / runtime-status 与悬置域），
// ESM 侧还有 persistent-input / input-render / claw-host 经 window.escapeHtml 取用。
// renderer 不注册：它原来的唯一读点就是本模块求值期（原 classic bootstrap 造桥），
// 合并后消费面归零，随本批注销。enhanceMarkdownTables 由 chat-renderer 具名 import，
// 不上桥。
const bridgeState = {
  escapeHtml,
  renderMarkdown,
  enhanceMathInElement,
  splitMarkdownBlocks,
  isEditableMarkdownBlock,
  replaceMarkdownBlock,
};
window.KernelState.defineKey('markdown-utils', 'escapeHtml', escapeHtml);
window.KernelState.defineKey('markdown-utils', 'renderMarkdown', renderMarkdown);
window.KernelState.defineKey('markdown-utils', 'enhanceMathInElement', enhanceMathInElement);
window.KernelState.defineKey('markdown-utils', 'splitMarkdownBlocks', splitMarkdownBlocks);
window.KernelState.defineKey('markdown-utils', 'isEditableMarkdownBlock', isEditableMarkdownBlock);
window.KernelState.defineKey('markdown-utils', 'replaceMarkdownBlock', replaceMarkdownBlock);
window.KernelState.claim('markdown-utils', {
  get: (key) => bridgeState[key],
  set: (key, value) => { bridgeState[key] = value; },
});

window.ClawFW.actions.registerMany({
  'markdown.copyCode': (el) => copyMarkdownCode(el),
  'markdown.copyTable': (el) => copyMarkdownTable(el),
  'markdown.openTableZoom': (el) => openTableZoom(el),
  'markdown.openImageZoom': (el) => openImageZoom(el?.dataset?.zoomSrc || el?.src),
});

window.addEventListener('load', () => {
  enhanceMathInElement(document.body);
  refreshMarkdownTableBleed();
  initMarkdownTableBleedObserver();
});

export {
  escapeHtml,
  CHAT_ROW_MAX_WIDTH_PX,
  tableToMarkdown,
  findTableFromActionButton,
  copyMarkdownTable,
  openTableZoom,
  openImageZoom,
  copyMarkdownCode,
  updateMarkdownTableFadeState,
  upgradeWideTable,
  enhanceMarkdownTables,
  refreshMarkdownTableBleed,
  initMarkdownTableBleedObserver,
  enhanceMathInElement,
};
