// 文件面板（DSH 式页签/分栏模型）：
// - 一切皆页签：每个 pane = 上方 gen-ui-surface-tabs 页签条 + 下方单一内容区，
//   默认单 pane；「文件树」是首个 pane 里不可关闭的常驻页签，可像文件页签
//   一样拖拽分栏/转移（源 pane 只剩它时不可拆）。
// - 单 pane 的文件页签按拖动落点拆栏：内容区上半区按左右半区，下半区
//   向下拆分，构成倒 T 命中区；最多 2 个 pane，divider 按方向
//   调整宽度/高度。双 pane 时整块对方 pane 是移动落区，不再拆第三栏；
//   松开后移动页签到对方 pane（源 pane 因此变空则并回单 pane）。
// - 文件页签的拖拽有两种落点：面板内（分栏/转移/排序，按下移动即拿起）与面板外
//   的聊天输入框（生成文件引用，与文件树行拖拽同一份 FILE_REF_MIME 数据，
//   页签本身留在面板里）。引用用服务端解析出的绝对路径（FileTab.absolutePath）；
//   「文件树」页签不是文件，只参与面板内拖拽。
// - 页签行滚轮：悬停页签条时滚轮不穿透滚动页面；该行有隐藏页签（溢出）
//   时滚轮量转为该行横向滚动，未溢出则只拦截不动作。
// - 非激活页签保持挂载（display:none），滚动与视图状态不丢。
// - 按会话缓存状态：切换会话时把页签/分栏/展开/文件内容快照进内存缓存，
//   切回原会话即恢复（面板关闭重开也恢复，上限 8 个会话，LRU 淘汰）。
// - 无任何轮询：会话身份经 claw:session-view-changed 事件感知；目录在
//   面板打开与每次展开目录时读取（展开即取最新，无需手动刷新按钮）。
// - 现场上下文与文件导航经本实例的 scene-context.js 交接；在 React 懒加载前开始接收。
// - diff 页签：身份 = 基线（工作区对 HEAD / commit:<hash>）+ 仓库内相对路径，
//   与普通文件页签（路径）互不覆盖；数据来自 /protoclaw/git/diff（仅本地），
//   正文由全局 diff2html 渲染，含摘要头、横向变更分布条与「打开原文件」；
//   切回页签时重读一次（不轮询），大 diff 可显式选择查看全文。
// - 文件按类型渲染（对齐 DSH DocumentPreview 支持矩阵）：markdown 走全局
//   renderMarkdown 管线；代码用全局 hljs 高亮 + 行号槽；图片走服务端 base64
//   dataUrl；csv/tsv 表格化；html/htm 以沙箱 iframe（禁脚本）渲染源码；
//   pdf/video/audio 经同源 raw 端点交给浏览器原生查看器；doc/ppt/pptx 由
//   服务端 LibreOffice 转 PDF 后走同一个 PDF iframe（引擎缺失时显示安装提示）；
//   其余后缀按文本读取，只有已知二进制容器判为不可预览。
// - 图片与 Word 的布局按 DSH 文档预览语义：默认适应宽度（缩到面板宽，
//   不放大超过 100%），内容居中、四周 12px 留白；固定倍率 25%–400%
//   （100% = 图片固有像素 / Word 页面 96dpi 宽），Ctrl+滚轮（含触控板捏合）
//   以指针为锚点缩放。Word 以页面为单位缩放，页间 12px + 页影 + 文档底色，
//   窄面板下整页可见而不是被裁掉两侧。
// - 树行图标照搬 DSH：目录 = 开/合文件夹图标（三级墨色），文件 = 按类型
//   着色的 FileTypeIcon（代码/配置为全彩方章，其余为「页身 + 类型角标」）。
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type {
  CSSProperties, DragEvent as ReactDragEvent, MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent, RefObject,
} from 'react';
import { createRoot } from 'react-dom/client';
import cssText from './style.css';
import { FileTypeIcon, FolderCloseIcon, FolderOpenIcon, ZoomInIcon, ZoomOutIcon } from './icons.tsx';
import type { Identity, PanelContext, SceneContextSource } from './scene-context.js';
import type { ReactNode } from 'react';
import { FILE_REF_MIME, normalizeFileReference } from '../../modules/file-reference-format.js';

type Entry = { name: string; path: string; absolutePath?: string; kind: 'directory' | 'file'; supported?: boolean; size?: number };
type TreeNode = { entries?: Entry[]; loading?: boolean; error?: string };
type StreamedKind = 'pdf' | 'video' | 'audio' | 'office-pdf' | 'docx' | 'xlsx';
type StreamedPreview = { [Kind in StreamedKind]: { state: Kind; url: string; mimeType: string } }[StreamedKind];
type DiffDescriptor = { dir: string; path: string; from?: string; commit?: string };
type DiffHunk = { oldStart: number; oldLines: number; newStart: number; newLines: number; added: number; removed: number };
type DiffData = {
  path: string;
  from?: string | null;
  status: 'added' | 'modified' | 'deleted' | 'renamed' | 'unchanged' | string;
  added: number;
  removed: number;
  binary: boolean;
  truncated: boolean;
  patch: string;
  hunks: DiffHunk[];
  totalLines: number;
};
type Preview =
  | { state: 'loading' }
  | { state: 'error'; message: string }
  | { state: 'text'; content: string }
  | { state: 'image'; dataUrl: string; mimeType: string }
  | { state: 'diff'; diff: DiffData }
  | StreamedPreview;
type LineNavigation = { line: number };
type FileTab = {
  path: string;
  name: string;
  preview: Preview;
  readToken?: symbol;
  navigation?: LineNavigation;
  absolutePath?: string;
  diffTarget?: DiffDescriptor;
  diffFull?: boolean;
};
type Pane = { id: number; tabs: string[]; active: string }; // 页签 id：'tree' 或文件路径
// center = 双 pane 时的落区形态：整个对方 pane 高亮，语义是移动页签而非再拆分。
type SplitDirection = 'horizontal' | 'vertical'; // horizontal = 左右分栏，vertical = 上下分栏
type DockHint = { paneId: number; side: 'left' | 'right' | 'bottom' | 'center' };
/** 文档页签的显示倍率：适应宽度（默认）或固定倍率（1 = 固有尺寸）。 */
type ViewScale = { kind: 'fit' } | { kind: 'fixed'; scale: number };
type PanelSnapshot = {
  tree: Record<string, TreeNode>;
  expanded: Set<string>;
  files: Record<string, FileTab>;
  panes: Pane[];
  activePaneId: number;
  splitRatio: number;
  splitDirection: SplitDirection;
  viewScales: Record<string, ViewScale>;
  nextPaneId: number;
};

const TREE_TAB = 'tree';
const DIFF_TAB_PREFIX = 'diff:';
const DIFF_STATUS_LABEL: Record<string, string> = {
  added: '新增', modified: '修改', deleted: '删除', renamed: '重命名', unchanged: '未变更',
};
// 页签身份 = 基线 + 仓库内相对路径；与普通文件页签（路径）互不覆盖。
function diffTabId(target: DiffDescriptor) {
  const baseline = target.commit ? `commit:${target.commit}` : 'worktree';
  return `${DIFF_TAB_PREFIX}${baseline}:${target.path}`;
}
function diffTabName(target: DiffDescriptor) {
  const base = target.path.split('/').pop() || target.path;
  return target.commit ? `${base} (${target.commit.slice(0, 7)})` : `${base} (变更)`;
}
const MARKDOWN_EXTENSIONS = new Set(['.md', '.markdown', '.mdx']);
const HTML_EXTENSIONS = new Set(['.html', '.htm']);
const CSV_EXTENSIONS = new Set(['.csv', '.tsv']);
const HLJS_LANGUAGE_BY_EXTENSION: Record<string, string> = {
  '.js': 'javascript', '.jsx': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript',
  '.ts': 'typescript', '.tsx': 'typescript',
  '.json': 'json', '.jsonc': 'json',
  '.css': 'css', '.scss': 'scss', '.less': 'less',
  '.html': 'xml', '.htm': 'xml', '.xml': 'xml', '.svg': 'xml',
  '.yaml': 'yaml', '.yml': 'yaml', '.toml': 'ini', '.ini': 'ini', '.env': 'ini',
  '.sh': 'bash', '.bash': 'bash', '.ps1': 'powershell', '.bat': 'dos', '.cmd': 'dos',
  '.py': 'python', '.rb': 'ruby', '.go': 'go', '.rs': 'rust', '.java': 'java',
  '.c': 'c', '.h': 'c', '.cpp': 'cpp', '.hpp': 'cpp', '.cs': 'csharp',
  '.kt': 'kotlin', '.kts': 'kotlin', '.swift': 'swift', '.dart': 'dart',
  '.scala': 'scala', '.lua': 'lua', '.pl': 'perl',
  '.sql': 'sql', '.diff': 'diff', '.patch': 'diff',
  '.md': 'markdown', '.markdown': 'markdown', '.graphql': 'graphql', '.proto': 'protobuf',
};

// 会话级状态缓存：面板卸载/会话切换都不丢，LRU 上限 8 个会话。
const sessionStateCache = new Map<string, PanelSnapshot>();
const MAX_CACHED_SESSIONS = 8;

function extensionOf(filePath: string) {
  const name = filePath.split('/').pop() || '';
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot).toLowerCase() : '';
}

function readIdentity(explicit?: { agentId?: string; sessionId?: string } | null): Identity {
  const source = explicit && (explicit.agentId || explicit.sessionId)
    ? explicit
    : (typeof window.getCurrentSessionViewIdentity === 'function' ? window.getCurrentSessionViewIdentity() : null);
  return { agentId: String(source?.agentId || ''), sessionId: String(source?.sessionId || '') };
}

function identityEquals(a: Identity, b: Identity) {
  return a.agentId === b.agentId && a.sessionId === b.sessionId;
}

function clampRatio(value: number) {
  return Math.min(0.8, Math.max(0.2, value));
}

/** diff 页签取数：git 域只读端点，按「仓库根 + 仓库内相对路径 + 基线」查询。 */
async function fetchDiffFor(target: DiffDescriptor, full: boolean): Promise<DiffData> {
  const response = await fetch('/protoclaw/git/diff', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      dir: target.dir,
      path: target.path,
      ...(target.from ? { from: target.from } : {}),
      ...(target.commit ? { commit: target.commit } : {}),
      ...(full ? { full: true } : {}),
    }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(String(data?.error || `HTTP ${response.status}`));
  return data as DiffData;
}

/** 仓库根 + 仓库内相对路径 → 可交给文件读取端点的绝对路径（按仓库根的分隔符风格拼接）。 */
function joinDiffAbsolutePath(dir: string, relPath: string) {
  const blankRoot = dir.replace(/[\\/]+$/, '');
  const rel = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!blankRoot) return '/' + rel;
  const sep = blankRoot.includes('\\') && !blankRoot.includes('/') ? '\\' : '/';
  return blankRoot + sep + rel.replace(/\//g, sep);
}

// pdf / video / audio 的预览地址：同源 raw 端点直连（页面 CSP default-src 'self'
// 允许同源 iframe/media；data: 与 blob: 均会被 CSP 拦截，不可用）。
function streamedPreviewUrl(endpoint: 'raw' | 'office-pdf', identity: Identity, filePath: string, modifiedAt: number, size: number) {
  const params = new URLSearchParams({
    agentId: identity.agentId,
    sessionId: identity.sessionId,
    path: filePath,
    // 第二段经 URL 读取字节；文件变化时让浏览器和预览组件都看到新资源。
    version: `${modifiedAt}:${size}`,
  });
  return `/protoclaw/workspace-files/${endpoint}?${params.toString()}`;
}

/** 服务端错误码 → 面板里的可读原因（能力缺失与格式问题要区分开）。 */
function previewErrorMessage(code: string) {
  switch (code) {
    case 'office_engine_unavailable':
      return '此格式需要本机安装 LibreOffice 才能预览（可用环境变量 CLAW_SOFFICE_PATH 指定 soffice 路径）';
    case 'office_convert_failed':
      return 'LibreOffice 转换失败，请用本机 Office 打开确认文件是否损坏';
    case 'office_convert_timeout':
      return 'LibreOffice 转换超时，文档可能过大或结构异常';
    case 'binary_content':
      return '此文件是二进制内容，暂不支持预览';
    case 'unsupported_file_type':
      return '此文件类型暂不支持预览';
    case 'file_too_large':
      return '文件超过预览大小上限';
    default:
      return code;
  }
}

function renderMarkdownHtml(text: string): string | null {
  try {
    if (typeof window.renderMarkdown === 'function') return String(window.renderMarkdown(text) ?? '');
  } catch { /* 渲染管线不可用时回退源码视图 */ }
  return null;
}

/** RFC4180 风格分隔表解析：引号转义 + 换行符归一，分隔符按首行频次探测。 */
function parseDelimitedTable(text: string, forcedDelimiter?: string): string[][] {
  const firstBreak = text.indexOf('\n');
  const firstLine = text.slice(0, firstBreak === -1 ? text.length : firstBreak);
  let delimiter = forcedDelimiter ?? ',';
  if (!forcedDelimiter) {
    let best = -1;
    for (const candidate of [',', ';', '\t', '|']) {
      const count = firstLine.split(candidate).length - 1;
      if (count > best) { best = count; delimiter = candidate; }
    }
  }
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else field += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === delimiter) { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
    } else field += ch;
  }
  row.push(field);
  if (row.length > 1 || row[0] !== '') rows.push(row);
  return rows;
}

const CSV_MAX_ROWS = 2000;
const CSV_MAX_COLUMNS = 80;

/* ── 文档缩放（图片 / Word 共用）──────────────────────────
 * 语义对齐 DSH 文档预览：默认「适应宽度」——缩到面板可用宽，绝不放大超过
 * 100%（小图保持固有尺寸并居中）；超高图 / 长页纵向滚动。固定倍率档位与
 * DSH 一致（25% / 50% / 100% / 150% / 200% + 25% 递增至 400%），100% 等于
 * 图片固有像素或 Word 页面 96dpi 下的 CSS 宽。 */
const FIT_VIEW: ViewScale = { kind: 'fit' };
const ZOOM_STEPS = [0.25, 0.5, 0.75, 1, 1.5, 2, 2.5, 3, 4];
const ZOOM_MIN = 0.25;
const ZOOM_MAX = 4;
/** 内容四周留白（scroll 容器左右 padding 各 12）：适应宽度时从可用宽里扣除。 */
const DOC_INSET = 24;

function clampZoom(value: number) {
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, value));
}

/** 档位按钮的下一步：以 25 个百分点为步长（DSH 的 ± 口径），结果落在
 *  标准档位附近时吸附过去，避免出现「适应宽度 74% → 75%」这种按了等于
 *  没按、或 97% 这类奇怪读数。 */
function nextZoomStep(scale: number, direction: 1 | -1) {
  const raw = scale + direction * 0.25;
  const snapped = ZOOM_STEPS.find(step => Math.abs(step - raw) <= 0.06);
  return clampZoom(snapped ?? raw);
}

/** 观察滚动容器的内容宽（clientWidth 已扣除纵向滚动条），适应宽度据此重算。 */
function useClientWidth(ref: RefObject<HTMLElement | null>, onChange: (width: number) => void) {
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const measure = () => onChange(element.clientWidth);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref, onChange]);
}

type ZoomAnchor = { contentX: number; contentY: number; viewX: number; viewY: number; ratio: number };

/** Ctrl+滚轮 / 触控板捏合缩放：以指针为锚点换算滚动位置，滚轮期间进入固定倍率。 */
function useWheelZoom(
  scrollRef: RefObject<HTMLElement | null>,
  scale: number,
  onScale: (next: number) => void,
) {
  const anchorRef = useRef<ZoomAnchor | null>(null);
  const scaleRef = useRef(scale);
  scaleRef.current = scale;
  useLayoutEffect(() => {
    const element = scrollRef.current;
    const anchor = anchorRef.current;
    anchorRef.current = null;
    if (!element || !anchor) return;
    element.scrollLeft = Math.max(0, anchor.contentX * anchor.ratio - anchor.viewX);
    element.scrollTop = Math.max(0, anchor.contentY * anchor.ratio - anchor.viewY);
  }, [scrollRef, scale]);
  useEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey) return;
      event.preventDefault();
      const current = scaleRef.current;
      const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16
        : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? element.clientHeight : 1;
      const delta = Math.max(-40, Math.min(40, event.deltaY * unit));
      const next = clampZoom(current * Math.exp(-delta * 0.01));
      if (Math.abs(next - current) < 0.001) return;
      const bounds = element.getBoundingClientRect();
      anchorRef.current = {
        contentX: element.scrollLeft + (event.clientX - bounds.left),
        contentY: element.scrollTop + (event.clientY - bounds.top),
        viewX: event.clientX - bounds.left,
        viewY: event.clientY - bounds.top,
        ratio: next / current,
      };
      scaleRef.current = next;
      onScale(next);
    };
    // 原生监听（passive:false）：Ctrl+滚轮是浏览器整页缩放手势，必须拦截。
    element.addEventListener('wheel', onWheel, { passive: false });
    return () => element.removeEventListener('wheel', onWheel);
  }, [scrollRef, onScale]);
}

/** 文档工具条：尺寸/页数元信息 + 缩放档位 + 适应宽度开关。 */
function DocumentBar({ meta, scale, fit, onFit, onScale }: {
  meta: string;
  scale: number;
  fit: boolean;
  onFit: () => void;
  onScale: (next: number) => void;
}) {
  return (
    <div className="wf-doc-bar">
      <span className="wf-doc-meta">{meta}</span>
      <div className="wf-doc-zoom">
        <button
          type="button"
          className="wf-doc-step"
          title="缩小"
          aria-label="缩小"
          onClick={() => onScale(nextZoomStep(scale, -1))}
        >
          <ZoomOutIcon size={14} />
        </button>
        <span className="wf-doc-zoom-value">{Math.round(scale * 100)}%</span>
        <button
          type="button"
          className="wf-doc-step"
          title="放大"
          aria-label="放大"
          onClick={() => onScale(nextZoomStep(scale, 1))}
        >
          <ZoomInIcon size={14} />
        </button>
        <button
          type="button"
          className={`wf-doc-fit${fit ? ' is-active' : ''}`}
          aria-pressed={fit}
          onClick={onFit}
        >适应宽度</button>
      </div>
    </div>
  );
}

/** 图片预览：按宽度自适应 + 固定倍率，溢出时按住左键拖动平移。
 *  与 DSH 一致，`<img>` 直接吃 dataUrl（SVG 在此模式下脚本不会执行）。 */
function ImageView({ file, tabId, view, onScaleChange }: {
  file: FileTab;
  tabId: string;
  view: ViewScale;
  onScaleChange: (tabId: string, next: ViewScale) => void;
}) {
  const preview = file.preview;
  const dataUrl = preview.state === 'image' ? preview.dataUrl : '';
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [available, setAvailable] = useState(0);
  const [intrinsic, setIntrinsic] = useState<{ width: number; height: number } | null>(null);
  const [failed, setFailed] = useState(false);
  const [panning, setPanning] = useState(false);
  const [pannable, setPannable] = useState(false);
  const panRef = useRef<{ id: number; x: number; y: number } | null>(null);
  const surfaceRef = useRef<HTMLDivElement | null>(null);
  useClientWidth(stageRef, setAvailable);
  // 适应宽度：只看宽，不放大（DSH fitWidthZoom 同口径）；高图由纵向滚动承接。
  const fitScale = intrinsic && available > 0
    ? Math.min(1, Math.max(1, available - DOC_INSET) / intrinsic.width)
    : 1;
  const scale = view.kind === 'fit' ? fitScale : view.scale;
  const width = intrinsic ? Math.max(1, Math.round(intrinsic.width * scale)) : null;
  const applyScale = useCallback(
    (next: number) => onScaleChange(tabId, { kind: 'fixed', scale: clampZoom(next) }),
    [onScaleChange, tabId],
  );
  useWheelZoom(stageRef, scale, applyScale);
  useEffect(() => { setFailed(false); }, [dataUrl]);
  // 内容溢出才允许拖动平移（与 DSH 同口径）：光标据此在 grab / 默认间切换，
  // 图片完整落在视口内时不给「可拖动」的错误暗示。
  useLayoutEffect(() => {
    const element = stageRef.current;
    if (!element) return;
    const measure = () => setPannable(element.scrollWidth > element.clientWidth + 1
      || element.scrollHeight > element.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    if (surfaceRef.current) observer.observe(surfaceRef.current);
    return () => observer.disconnect();
  }, [width, available]);

  const endPan = () => {
    panRef.current = null;
    setPanning(false);
  };
  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    const element = stageRef.current;
    if (!element || event.button !== 0 || event.pointerType !== 'mouse') return;
    if (element.scrollWidth <= element.clientWidth && element.scrollHeight <= element.clientHeight) return;
    panRef.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
    element.setPointerCapture(event.pointerId);
    setPanning(true);
  };
  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const element = stageRef.current;
    const pan = panRef.current;
    if (!element || !pan || pan.id !== event.pointerId) return;
    if (event.buttons !== 1) { endPan(); return; }
    element.scrollLeft += pan.x - event.clientX;
    element.scrollTop += pan.y - event.clientY;
    pan.x = event.clientX;
    pan.y = event.clientY;
  };

  return (
    <div className="wf-doc-view">
      <DocumentBar
        meta={intrinsic ? `${intrinsic.width} × ${intrinsic.height}` : (failed ? file.name : '正在读取图片…')}
        scale={scale}
        fit={view.kind === 'fit'}
        onFit={() => onScaleChange(tabId, FIT_VIEW)}
        onScale={applyScale}
      />
      <div
        ref={stageRef}
        className={`wf-image-stage${pannable ? ' is-pannable' : ''}${panning ? ' is-panning' : ''}`}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endPan}
        onPointerCancel={endPan}
        onLostPointerCapture={endPan}
      >
        {failed
          ? <div className="wf-empty wf-error">无法显示此图片</div>
          : <div className="wf-image-frame" style={{ visibility: width === null ? 'hidden' : 'visible' }}>
            <div className="wf-image-surface" ref={surfaceRef} style={width === null ? undefined : { width }}>
              <img
                src={dataUrl}
                alt={file.name}
                draggable={false}
                onLoad={event => setIntrinsic({
                  width: event.currentTarget.naturalWidth,
                  height: event.currentTarget.naturalHeight,
                })}
                onError={() => setFailed(true)}
              />
            </div>
          </div>}
      </div>
    </div>
  );
}

/** docx 预览：raw URL 取字节流交给 docx-preview 保留排版渲染。
 *  DSH 的 word 方案是 LibreOffice 转 PDF（本机无该引擎），此处取等效浏览器端渲染：
 *  页面按固定页宽产出，面板再以 CSS zoom 把整页缩到可视宽——保留 Word 的
 *  分页与版心比例，而不是让正文按窄栏重排。渲染库按需动态 import。 */
function DocxView({ file, tabId, view, onScaleChange }: {
  file: FileTab;
  tabId: string;
  view: ViewScale;
  onScaleChange: (tabId: string, next: ViewScale) => void;
}) {
  const url = file.preview.state === 'docx' ? file.preview.url : '';
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const pagesRef = useRef<HTMLDivElement | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [rendering, setRendering] = useState(true);
  const [pageWidth, setPageWidth] = useState(0);
  const [pageCount, setPageCount] = useState(0);
  const [available, setAvailable] = useState(0);
  useClientWidth(scrollRef, setAvailable);
  useEffect(() => {
    const container = pagesRef.current;
    if (!container) return;
    let cancelled = false;
    setError(null);
    setRendering(true);
    setPageWidth(0);
    setPageCount(0);
    container.replaceChildren();
    (async () => {
      try {
        const [response, module] = await Promise.all([fetch(url), import('docx-preview')]);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        if (cancelled) return;
        await module.renderAsync(await response.arrayBuffer(), container, container, {
          // 不用库自带 wrapper：它是灰底 + 30px 内边距 + 固定页宽居中，窄面板下
          // 页面两侧会被裁掉且左缘无法滚回。页容器与留白由面板自己掌握。
          inWrapper: false, ignoreWidth: false, ignoreHeight: false, ignoreFonts: false,
          breakPages: true, renderHeaders: true, renderFooters: true,
        });
        if (cancelled) return;
        setPageCount(container.querySelectorAll('section').length);
        setRendering(false);
      } catch (cause) {
        if (cancelled) return;
        setRendering(false);
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    })();
    return () => { cancelled = true; };
  }, [url]);
  // 页面基准宽单独观测：非激活页签是 display:none，渲染完成时 offsetWidth 为 0；
  // 挂到页容器上后，页签激活（尺寸从 0 变为实际值）时重新取一次。offsetWidth
  // 是未缩放的布局宽（CSS zoom 不影响它），可以直接当 100% 基准。
  useEffect(() => {
    const container = pagesRef.current;
    if (!container) return;
    const measure = () => {
      const first = container.querySelector('section');
      const width = first ? Math.ceil((first as HTMLElement).offsetWidth) : 0;
      if (width > 0) setPageWidth(current => current === width ? current : width);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    return () => observer.disconnect();
  }, [url, rendering]);
  const fitScale = pageWidth > 0 && available > 0
    ? Math.min(1, Math.max(1, available - DOC_INSET) / pageWidth)
    : 1;
  const scale = view.kind === 'fit' ? fitScale : view.scale;
  const applyScale = useCallback(
    (next: number) => onScaleChange(tabId, { kind: 'fixed', scale: clampZoom(next) }),
    [onScaleChange, tabId],
  );
  useWheelZoom(scrollRef, scale, applyScale);

  return (
    <div className="wf-doc-view">
      <DocumentBar
        meta={pageCount > 0 ? `${pageCount} 页` : (error ? file.name : '正在读取文档…')}
        scale={scale}
        fit={view.kind === 'fit'}
        onFit={() => onScaleChange(tabId, FIT_VIEW)}
        onScale={applyScale}
      />
      {error
        ? <div className="wf-empty wf-error">无法渲染文档：{error}</div>
        : <div className="wf-docx-stage">
          <div className="wf-docx-scroll" ref={scrollRef} aria-label={file.name}>
            <div
              className="wf-docx-pages"
              ref={pagesRef}
              style={{ '--wf-docx-scale': String(scale) } as CSSProperties}
            />
          </div>
          {rendering && <div className="wf-docx-status" role="status">正在排版文档…</div>}
        </div>}
    </div>
  );
}

/** xlsx 预览：SheetJS 读取首个工作表，按单元格数据自渲染表格（复用 CSV 表样式，
 *  不引入 sheet_to_html 的原始 HTML 注入面）。与 DSH 自研 Excel 解析器语义一致：
 *  展示数据网格而非还原排版。 */
function XlsxView({ url }: { url: string }) {
  const [rows, setRows] = useState<string[][] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    setRows(null);
    setError(null);
    (async () => {
      try {
        const [response, XLSX] = await Promise.all([fetch(url), import('xlsx')]);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const workbook = XLSX.read(await response.arrayBuffer(), { type: 'array' });
        const sheetName = workbook.SheetNames[0];
        const sheet = sheetName ? workbook.Sheets[sheetName] : undefined;
        if (!sheet) throw new Error('工作簿中没有工作表');
        const matrix = XLSX.utils.sheet_to_json<string[]>(sheet, { header: 1, raw: false, defval: '' });
        if (cancelled) return;
        setRows(matrix.map(row => row.map(cell => String(cell ?? ''))));
      } catch (cause) {
        if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause));
      }
    })();
    return () => { cancelled = true; };
  }, [url]);
  if (error) return <div className="wf-empty wf-error">无法读取表格：{error}</div>;
  if (!rows) return <div className="wf-empty">正在解析表格…</div>;
  const truncatedRows = rows.length > CSV_MAX_ROWS;
  const truncatedColumns = rows.some(row => row.length > CSV_MAX_COLUMNS);
  const visible = rows.slice(0, CSV_MAX_ROWS).map(row => row.slice(0, CSV_MAX_COLUMNS));
  return (
    <div className="wf-csv-wrap">
      <table className="wf-csv-table">
        <tbody>
          {visible.map((row, rowIndex) => (
            <tr key={rowIndex} className={rowIndex === 0 ? 'wf-csv-head' : undefined}>
              {row.map((cell, columnIndex) => <td key={columnIndex}>{cell}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
      {(truncatedRows || truncatedColumns) && (
        <div className="wf-csv-note">仅显示首个工作表前 {CSV_MAX_ROWS} 行 / {CSV_MAX_COLUMNS} 列，完整内容请打开源文件</div>
      )}
    </div>
  );
}


function CsvView({ content, delimiter }: { content: string; delimiter?: string }) {
  const rows = useMemo(() => parseDelimitedTable(content, delimiter), [content, delimiter]);
  const truncatedRows = rows.length > CSV_MAX_ROWS;
  const truncatedColumns = rows.some(row => row.length > CSV_MAX_COLUMNS);
  const visible = useMemo(() => rows.slice(0, CSV_MAX_ROWS).map(row => row.slice(0, CSV_MAX_COLUMNS)), [rows]);
  return (
    <div className="wf-csv-wrap">
      <table className="wf-csv-table">
        <tbody>
          {visible.map((row, rowIndex) => (
            <tr key={rowIndex} className={rowIndex === 0 ? 'wf-csv-head' : undefined}>
              {row.map((cell, columnIndex) => <td key={columnIndex}>{cell}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
      {(truncatedRows || truncatedColumns) && (
        <div className="wf-csv-note">仅显示前 {CSV_MAX_ROWS} 行 / {CSV_MAX_COLUMNS} 列，完整内容请打开源文件</div>
      )}
    </div>
  );
}

function CodeView({ path, content, navigation, active }: {
  path: string; content: string; navigation?: LineNavigation; active: boolean;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const lastNavigation = useRef<LineNavigation | undefined>(undefined);
  useLayoutEffect(() => {
    const node = scrollRef.current;
    if (!node || !active || !navigation || lastNavigation.current === navigation) return;
    const gutter = node.querySelector('.wf-gutter');
    const lineHeight = gutter ? Number.parseFloat(getComputedStyle(gutter).lineHeight) : NaN;
    if (!Number.isFinite(lineHeight)) return;
    node.scrollTop = (navigation.line - 1) * lineHeight;
    lastNavigation.current = navigation;
  }, [active, navigation]);
  const lineNumbers = useMemo(() => content.split('\n').map((_, index) => index + 1).join('\n'), [content]);
  const language = HLJS_LANGUAGE_BY_EXTENSION[extensionOf(path)];
  const highlighted = useMemo(() => {
    if (!language || !window.hljs || typeof window.hljs.getLanguage !== 'function'
      || !window.hljs.getLanguage(language) || typeof window.hljs.highlight !== 'function') return null;
    try { return String(window.hljs.highlight(content, { language }).value ?? ''); } catch { return null; }
  }, [content, language]);
  return (
    <div className="wf-code-wrap" ref={scrollRef}>
      <div className="wf-gutter" aria-hidden="true">{lineNumbers}</div>
      {highlighted !== null
        ? <pre className="wf-code"><code className="hljs" dangerouslySetInnerHTML={{ __html: highlighted }} /></pre>
        : <pre className="wf-code"><code>{content}</code></pre>}
    </div>
  );
}

type Diff2HtmlApi = { html?: (diff: string, options?: Record<string, unknown>) => string };

function renderDiffHtml(patch: string, theme: 'light' | 'dark') {
  const api = (window as unknown as { Diff2Html?: Diff2HtmlApi }).Diff2Html;
  if (!api || typeof api.html !== 'function' || !patch) return '';
  try {
    return String(api.html(patch, {
      drawFileList: false,
      renderNothingWhenEmpty: false,
      matching: 'lines',
      diffStyle: 'word',
      outputFormat: 'line-by-line',
      colorScheme: theme,
    }) ?? '');
  } catch {
    return '';
  }
}

function readBodyTheme(): 'light' | 'dark' {
  return typeof document !== 'undefined' && document.body?.dataset?.theme === 'light' ? 'light' : 'dark';
}

/** 跟随宿主 data-theme 切换（diff2html 输出带主题类，且高亮配色由外层 CSS 变量驱动） */
function useBodyTheme(): 'light' | 'dark' {
  const [theme, setTheme] = useState<'light' | 'dark'>(readBodyTheme);
  useEffect(() => {
    if (typeof document === 'undefined' || !document.body || typeof MutationObserver === 'undefined') return;
    const observer = new MutationObserver(() => setTheme(readBodyTheme()));
    observer.observe(document.body, { attributes: true, attributeFilter: ['data-theme'] });
    return () => observer.disconnect();
  }, []);
  return theme;
}

/** 变更分布条：整根条 = 文件全长的等比压缩，改动区间按位置与篇幅标出；点击跳 hunk。 */
function DiffDistributionBar({ diff, onJump }: { diff: DiffData; onJump: (index: number) => void }) {
  const hunks = diff.hunks;
  if (hunks.length === 0) return null;
  const useOld = diff.status === 'deleted';
  const maxHunkEnd = hunks.reduce((max, hunk) => {
    const start = useOld ? hunk.oldStart : hunk.newStart;
    const span = Math.max(useOld ? hunk.oldLines : hunk.newLines, 1);
    return Math.max(max, start + span - 1);
  }, 0);
  const total = Math.max(diff.totalLines, maxHunkEnd, 1);
  return (
    <div className="wf-diff-bar" role="group" aria-label="变更分布">
      {hunks.map((hunk, index) => {
        const start = Math.max(useOld ? hunk.oldStart : hunk.newStart, 1);
        const span = Math.max(useOld ? hunk.oldLines : hunk.newLines, 1);
        const left = Math.min(((start - 1) / total) * 100, 99.2);
        const width = Math.max(Math.min((span / total) * 100, 100 - left), 0.8);
        const kind = hunk.added > 0 && hunk.removed > 0 ? 'mixed' : hunk.added > 0 ? 'add' : 'del';
        return (
          <button
            key={`${start}:${span}`}
            type="button"
            className={`wf-diff-bar-mark is-${kind}`}
            style={{ left: `${left}%`, width: `${width}%` }}
            title={`第 ${start} 行 · +${hunk.added} −${hunk.removed}`}
            aria-label={`跳到第 ${start} 行附近的改动`}
            onClick={() => onJump(index)}
          />
        );
      })}
    </div>
  );
}

/** 内核 diff 视图：摘要头 + 分布条 + 统一 diff（diff2html 渲染）；目标是自己扫一眼整体。 */
function DiffView({ file, diff, active, onOpenFile, onRequestFull }: {
  file: FileTab;
  diff: DiffData;
  active: boolean;
  onOpenFile: (line?: number) => void;
  onRequestFull: () => void;
}) {
  const bodyRef = useRef<HTMLDivElement>(null);
  const theme = useBodyTheme();
  const html = useMemo(() => renderDiffHtml(diff.patch, theme), [diff.patch, theme]);
  const target = file.diffTarget;
  const pathLabel = diff.from && diff.status === 'renamed' ? `${diff.from} → ${diff.path}` : diff.path;
  const statusLabel = DIFF_STATUS_LABEL[diff.status] ?? diff.status;
  const showCounts = !diff.binary && (diff.added > 0 || diff.removed > 0);
  const canOpenSource = !!target && diff.status !== 'deleted';
  const openLabel = target?.commit ? '打开当前文件' : '打开原文件';
  const firstChangedLine = diff.hunks.length ? Math.max(diff.hunks[0].newStart, 1) : undefined;

  // hunk 头点击折叠/展开当前段（只动已渲染 DOM 的行显示，不改补丁数据）
  const toggleHunkAt = (event: ReactMouseEvent<HTMLDivElement>) => {
    const target = event.target instanceof Element ? event.target : null;
    const infoCell = target?.closest('td.d2h-info');
    const headerRow = infoCell?.closest('tr');
    const tbody = headerRow?.closest('tbody');
    if (!headerRow || !tbody) return;
    const collapsed = headerRow.classList.toggle('wf-hunk-collapsed');
    let row = headerRow.nextElementSibling as HTMLElement | null;
    while (row && !row.querySelector('td.d2h-info')) {
      row.classList.toggle('wf-hunk-hidden', collapsed);
      row = row.nextElementSibling as HTMLElement | null;
    }
  };

  const jumpToHunk = (index: number) => {
    const container = bodyRef.current;
    if (!container) return;
    const header = container.querySelectorAll<HTMLElement>('.wf-diff-html .d2h-code-linenumber.d2h-info')[index];
    if (!header) return;
    const row = header.closest('tr') ?? header;
    const delta = row.getBoundingClientRect().top - container.getBoundingClientRect().top;
    // 吸顶的 hunk 头自身占位：滚到它下方一点，避免被自身盖住
    container.scrollTo({ top: container.scrollTop + delta - 28, behavior: 'smooth' });
  };

  return (
    <div className={`wf-diff${active ? ' is-active' : ''}`}>
      <div className="wf-diff-head">
        <div className="wf-diff-head-main">
          <span className="wf-diff-path" title={pathLabel}>{pathLabel}</span>
          <span className={`wf-diff-status is-${diff.status}`}>{statusLabel}</span>
          {showCounts && (
            <span className="wf-diff-counts">
              {diff.added > 0 && <span className="wf-diff-add">+{diff.added}</span>}
              {diff.removed > 0 && <span className="wf-diff-del">−{diff.removed}</span>}
            </span>
          )}
        </div>
        {canOpenSource && (
          <button
            type="button"
            className="wf-diff-action"
            title={openLabel}
            onClick={() => onOpenFile(firstChangedLine)}
          >{openLabel}</button>
        )}
      </div>
      {!diff.binary && diff.hunks.length > 0 && <DiffDistributionBar diff={diff} onJump={jumpToHunk} />}
      <div className="wf-diff-body" ref={bodyRef}>
        {diff.status === 'unchanged' ? (
          <div className="wf-empty">{target?.commit ? '该提交未改动此文件' : '文件没有变更（与 HEAD 一致）'}</div>
        ) : diff.binary ? (
          <div className="wf-empty">二进制文件已改变，无法显示文本差异</div>
        ) : diff.truncated ? (
          <div className="wf-empty wf-diff-truncated">
            <span>变更较大（+{diff.added} −{diff.removed} 行），未展示差异内容</span>
            {!file.diffFull && (
              <button type="button" className="wf-diff-action" onClick={onRequestFull}>仍然查看全文</button>
            )}
          </div>
        ) : html ? (
          <div className="wf-diff-html" onClick={toggleHunkAt} dangerouslySetInnerHTML={{ __html: html }} />
        ) : (
          <div className="wf-empty">没有可显示的差异内容</div>
        )}
      </div>
    </div>
  );
}

function FileView({ file, tabId, active, view, onScaleChange, onOpenDiffSource, onRequestFullDiff }: {
  file: FileTab;
  tabId: string;
  active: boolean;
  view: ViewScale;
  onScaleChange: (tabId: string, next: ViewScale) => void;
  onOpenDiffSource: (line?: number) => void;
  onRequestFullDiff: () => void;
}) {
  const isDiffTab = tabId.startsWith(DIFF_TAB_PREFIX);
  const preview = file.preview;
  if (preview.state === 'loading') return <div className="wf-empty">{isDiffTab ? '正在读取变更…' : '正在读取文件…'}</div>;
  if (preview.state === 'error') return <div className="wf-empty wf-error">{isDiffTab ? '无法读取变更：' : '无法打开文件：'}{preview.message}</div>;
  if (preview.state === 'diff') {
    return <DiffView file={file} diff={preview.diff} active={active} onOpenFile={onOpenDiffSource} onRequestFull={onRequestFullDiff} />;
  }
  if (preview.state === 'image') {
    return <ImageView file={file} tabId={tabId} view={view} onScaleChange={onScaleChange} />;
  }
  if (preview.state === 'pdf' || preview.state === 'office-pdf') {
    return <iframe className="wf-binary-frame" src={preview.url} title={file.name} />;
  }
  if (preview.state === 'docx') {
    return <DocxView file={file} tabId={tabId} view={view} onScaleChange={onScaleChange} />;
  }
  if (preview.state === 'xlsx') {
    return <XlsxView url={preview.url} name={file.name} />;
  }
  if (preview.state === 'video') {
    return <div className="wf-media-stage"><video controls preload="metadata" src={preview.url} /></div>;
  }
  if (preview.state === 'audio') {
    return <div className="wf-media-stage wf-media-audio"><audio controls preload="metadata" src={preview.url} /></div>;
  }
  const extension = extensionOf(file.path);
  if (MARKDOWN_EXTENSIONS.has(extension)) {
    const html = renderMarkdownHtml(preview.content);
    if (html !== null) return <div className="wf-md markdown-body" dangerouslySetInnerHTML={{ __html: html }} />;
  }
  if (CSV_EXTENSIONS.has(extension)) return <CsvView content={preview.content} delimiter={extension === '.tsv' ? '\t' : undefined} />;
  if (HTML_EXTENSIONS.has(extension)) {
    return <iframe className="wf-binary-frame" srcDoc={preview.content} sandbox="" title={file.name} />;
  }
  return <CodeView path={file.path} content={preview.content} navigation={file.navigation} active={active} />;
}

/* ── 页签分行：确定性算法（用户澄清的规则）─────────────────
 * 换行判定只有一个：不换行就会完全隐藏的页签才换到下一行。
 * 全部页签按文件面板压缩宽度（88）计，
 * 本行容量 capacity = ceil(容器宽 / 88)：第 capacity 个页签左缘仍在
 * 容器内（部分可见，溢出部分由行滚动容器裁切）；只有左缘会越过容器
 * 右缘的页签才换行。因此满行行尾永远顶到右缘，不出现空档；最后一行
 * 允许不满（它是行尾，无空档问题）。
 * 不做逐页签宽度测量——只依赖容器宽度，天然免疫字体加载/布局时序。 */
const TAB_MIN_WIDTH = 88;

function computeTabRows(tabIds: string[], available: number): string[][] {
  if (available <= 0 || tabIds.length <= 1) return [tabIds];
  const capacity = Math.max(1, Math.ceil(available / TAB_MIN_WIDTH));
  if (tabIds.length <= capacity) return [tabIds];
  const rows: string[][] = [];
  for (let index = 0; index < tabIds.length; index += capacity) {
    rows.push(tabIds.slice(index, index + capacity));
  }
  return rows;
}

function insertTabAt(tabs: string[], tabId: string, targetId: string, after: boolean) {
  const withoutDragged = tabs.filter(id => id !== tabId);
  const targetIndex = withoutDragged.indexOf(targetId);
  if (targetIndex < 0) return [...withoutDragged, tabId];
  withoutDragged.splice(targetIndex + (after ? 1 : 0), 0, tabId);
  return withoutDragged;
}

/* 拖拽手势门槛：
 * - DRAG_ARM_SLOP：按下后的位移达到该距离即视为拖动意图——页签进入“已拿起”
 *   态并放行原生 dragstart，鼠标按下即可拖，没有长按等待（按住一段时间才
 *   拿起会让“按下就拖”反而被取消，手感迟钝）。位移不足期间仍是普通点击。
 *   值取得比浏览器启动原生拖拽的位移阈值更小：触发拖拽的那次 pointermove
 *   先在 window 捕获监听里成立意图，dragstart 到来时不会再被拦下。
 * - DRAG_INTENT_DISTANCE：从拖拽起点算的意图距离。原生拖拽在按住后只需
 *   约 4-5px 的无感位移就会启动并持续触发 dragover，配合“始终显示最近
 *   槽位”会让蓝线在体感“没动”时就出现（多行页签下纵向漂移到相邻行同理）。
 *   位移不足该距离期间一律不显示插入线与停靠提示，释放也不触发排序。 */
const DRAG_ARM_SLOP = 3;
const DRAG_INTENT_DISTANCE = 24;

function WorkspaceFiles({ panelContext: initialPanelContext = {}, sceneContextSource }: {
  panelContext?: PanelContext;
  sceneContextSource: SceneContextSource;
}) {
  const [panelContext, setPanelContext] = useState<PanelContext>(initialPanelContext);
  const navigateRef = useRef<(request: { target: { path: string }; params?: { line?: number; diff?: DiffDescriptor } }) => void>(() => {});
  const contextRef = useRef(panelContext);
  const activeIdentityRef = useRef<Identity>(readIdentity(panelContext.identity));
  contextRef.current = panelContext;
  // 现场上下文在订阅前到达时，由事件源补投最新一份。
  useEffect(() => {
    const applySceneContext = (next: PanelContext) => {
      const previous = contextRef.current;
      const sceneChanged = previous.instanceKey !== next.instanceKey;
      const nextIdentity = readIdentity(next.identity);
      const identityChanged = !identityEquals(readIdentity(previous.identity), nextIdentity);
      setPanelContext(next);
      if (identityChanged) {
        activeIdentityRef.current = nextIdentity;
        setIdentity(current => identityEquals(current, nextIdentity) ? current : nextIdentity);
      }
      if (sceneChanged || identityChanged) {
        // 现场缓存键：instanceKey 稳定跨接续（同现场换代只换请求目标），
        // 默认现场退化为会话身份键（切会话换现场）
        const nextKey = next.instanceKey || `${nextIdentity.agentId}:${nextIdentity.sessionId}`;
        const cached = sessionStateCache.get(nextKey);
        if (cached) {
          setTree(cached.tree); setExpanded(cached.expanded); setFiles(cached.files); setPanes(cached.panes);
          setActivePaneId(cached.activePaneId); setSplitRatio(cached.splitRatio); setSplitDirection(cached.splitDirection);
          setViewScales(cached.viewScales ?? {}); nextPaneId.current = cached.nextPaneId;
        } else {
          setTree({}); setExpanded(new Set([''])); setFiles({}); setPanes([{ id: 1, tabs: [TREE_TAB], active: TREE_TAB }]);
          setActivePaneId(1); setSplitRatio(0.5); setSplitDirection('horizontal'); setViewScales({}); nextPaneId.current = 2;
        }
      }
    };
    return sceneContextSource.subscribe(applySceneContext);
  }, [sceneContextSource]);
  const [identity, setIdentity] = useState<Identity>(() => readIdentity(panelContext.identity));
  activeIdentityRef.current = identity;
  const [tree, setTree] = useState<Record<string, TreeNode>>({});
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(['']));
  const [files, setFiles] = useState<Record<string, FileTab>>({});
  const [panes, setPanes] = useState<Pane[]>([{ id: 1, tabs: [TREE_TAB], active: TREE_TAB }]);
  const [activePaneId, setActivePaneId] = useState(1);
  const [splitRatio, setSplitRatio] = useState(0.5);
  const [splitDirection, setSplitDirection] = useState<SplitDirection>('horizontal');
  const [dragTab, setDragTab] = useState<string | null>(null);
  const [dragReadyTab, setDragReadyTab] = useState<string | null>(null);
  const [dragOverTab, setDragOverTab] = useState<{ paneId: number; rowKey: string; tabId: string; side: 'before' | 'after'; offsetX: number } | null>(null);
  const dragArmOrigin = useRef<{ x: number; y: number } | null>(null);
  const dragPressTab = useRef<string | null>(null);
  const lastPointer = useRef<{ x: number; y: number } | null>(null);
  const dragStartOrigin = useRef<{ x: number; y: number } | null>(null);
  const [dockHint, setDockHint] = useState<DockHint | null>(null);
  const [viewScales, setViewScales] = useState<Record<string, ViewScale>>({});
  const paneRowRef = useRef<HTMLDivElement | null>(null);
  const tabstripRefs = useRef(new Map<number, HTMLDivElement | null>());
  const [tabRows, setTabRows] = useState<Record<number, string[][]>>({});

  // 页签分行重算：tab 集变化与容器宽度变化（ResizeObserver）都触发。
  // 确定性算法只读容器宽度，无逐页签测量，无时序问题。
  const recomputeTabRows = useCallback(() => {
    setTabRows(current => {
      const next: Record<number, string[][]> = {};
      let changed = false;
      for (const pane of panes) {
        const strip = tabstripRefs.current.get(pane.id) ?? null;
        const rows = computeTabRows(pane.tabs, strip ? strip.clientWidth : 0);
        next[pane.id] = rows;
        if (current[pane.id]?.join('\u0001') !== rows.join('\u0001')) changed = true;
      }
      return changed ? next : current;
    });
  }, [panes]);

  useLayoutEffect(() => { recomputeTabRows(); }, [panes, recomputeTabRows]);

  useEffect(() => {
    const observer = new ResizeObserver(() => recomputeTabRows());
    for (const element of tabstripRefs.current.values()) {
      if (element) observer.observe(element);
    }
    return () => observer.disconnect();
  }, [panes, recomputeTabRows]);

  // 页签行滚轮接管（原生监听，passive:false）：React 17+ 把 onWheel 以 passive
  // 注册在 root 上，preventDefault 不生效，无法拦截穿透滚动，必须原生注册。
  // 行为约定：悬停页签条时滚轮一律不带动页面/面板滚动（页签条是固定 UI）；
  // 该行溢出（scrollWidth > clientWidth，有被裁切的页签）时把滚轮量（纵+横）
  // 转为该行横向滚动；未溢出只拦截不动作。deltaMode 归一化兼容行/页模式。
  useEffect(() => {
    const cleanups: Array<() => void> = [];
    for (const strip of tabstripRefs.current.values()) {
      if (!strip) continue;
      const onWheel = (event: WheelEvent) => {
        const row = event.target instanceof Element ? event.target.closest('.wf-tab-row') : null;
        if (!row) return;
        event.preventDefault();
        if (row.scrollWidth <= row.clientWidth + 1) return;
        const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16
          : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? row.clientHeight : 1;
        row.scrollLeft += (event.deltaY + event.deltaX) * unit;
      };
      strip.addEventListener('wheel', onWheel, { passive: false });
      cleanups.push(() => strip.removeEventListener('wheel', onWheel));
    }
    return () => { for (const cleanup of cleanups) cleanup(); };
  }, [panes]);

  // 选中部分隐藏的页签 → 所在行横向滚动让它完整露出（含关闭按钮）；
  // 此后左侧出现部分隐藏项时，选中它则往回滚动露出。
  // 亚像素级（≤1px）的偏差直接忽略：flex 拉伸的行内和常带小数，逐次触发
  // 平滑滚动会让行持续微动，既无视觉价值也干扰指针交互的稳定性判定。
  useLayoutEffect(() => {
    for (const strip of tabstripRefs.current.values()) {
      const active = strip?.querySelector<HTMLElement>('.gen-ui-surface-tab-item.is-active');
      const row = active?.closest<HTMLElement>('.wf-tab-row');
      if (!strip || !active || !row) continue;
      const left = active.offsetLeft;
      const right = left + active.offsetWidth;
      const overshoot = right - (row.scrollLeft + row.clientWidth);
      const undershoot = row.scrollLeft - left;
      if (overshoot > 1) {
        row.scrollTo({ left: row.scrollLeft + overshoot, behavior: 'smooth' });
      } else if (undershoot > 1) {
        row.scrollTo({ left: left, behavior: 'smooth' });
      }
    }
  }, [panes, tabRows]);

  const renderTab = (pane: Pane, tabId: string) => {
    const isTree = tabId === TREE_TAB;
    const isDiff = tabId.startsWith(DIFF_TAB_PREFIX);
    const file = files[tabId];
    const isActive = pane.active === tabId;
    const label = isTree ? '文件树' : (file?.name ?? (tabId.split('/').pop() || tabId));
    const target = file?.diffTarget;
    const tabTitle = isTree ? '工作目录文件树' : isDiff
      ? (target ? `${target.path}${target.commit ? ` · 提交 ${target.commit}` : ' · 工作区对 HEAD'}` : tabId)
      : tabId;
    return (
      <div
        key={tabId}
        data-tab-id={tabId}
        className={`gen-ui-surface-tab-item${isActive ? ' is-active' : ''} wf-draggable-tab${dragTab === tabId ? ' is-drag-source' : ''}${dragReadyTab === tabId ? ' is-drag-ready' : ''}`}
        draggable
        onPointerDown={onTabPointerDown(tabId)}
        onDragStart={onTabDragStart(tabId)}
        onDragEnd={onTabDragEnd}
        onClick={event => {
          if (event.target instanceof Element && event.target.closest('.gen-ui-surface-tab-close')) return;
          activateTab(pane.id, tabId);
        }}
      >
        <button
          type="button"
          className="gen-ui-surface-tab"
          role="tab"
          aria-selected={isActive}
          title={tabTitle}
        >
          {isDiff
            ? <span className="wf-tab-icon wf-tab-diff-icon" aria-hidden="true">±</span>
            : (
              <span className="wf-tab-icon" aria-hidden="true">
                {isTree ? <FolderCloseIcon size={14} /> : <FileTypeIcon path={label} size={14} />}
              </span>
            )}
          <span className="wf-tab-label">{label}</span>
        </button>
        {!isTree && (
          <button
            type="button"
            className="gen-ui-surface-tab-close"
            title={`关闭 ${label}`}
            aria-label={`关闭 ${label}`}
            onClick={() => closeTab(pane.id, tabId)}
          >×</button>
        )}
      </div>
    );
  };
  const nextPaneId = useRef(2);
  const identityKey = panelContext.instanceKey || `${identity.agentId}:${identity.sessionId}`;
  // null = 组件刚挂载、尚未恢复过状态：保证 remount（面板折叠再展开）也走缓存恢复分支。
  const stateKeyRef = useRef<string | null>(null);
  const [sceneReady, setSceneReady] = useState(false);
  // 场景恢复计数：身份切换（含缓存恢复）后自增，触发激活页签的 diff 重读
  const [sceneTick, setSceneTick] = useState(0);

  // 每次提交后把状态快照进会话缓存（值为不可变快照，存引用即可）。
  // 先于身份切换 effect 定义：切换渲染发生时，本 effect 仍以旧 key 保存旧状态。
  // 挂载首轮（key 尚为 null）跳过：此时组件状态还是初始空值，写入会污染缓存。
  useEffect(() => {
    if (stateKeyRef.current === null) return;
    sessionStateCache.set(stateKeyRef.current, {
      tree, expanded, files, panes, activePaneId, splitRatio, splitDirection, viewScales, nextPaneId: nextPaneId.current,
    });
  });

  // 会话身份变化：事件驱动（session-view-state 广播），无轮询。
  useEffect(() => {
    const onViewChanged = (event: Event) => {
      const detail = (event as CustomEvent).detail as { identity?: { agentId?: string; sessionId?: string } } | undefined;
      const next = readIdentity(detail?.identity ?? null);
      activeIdentityRef.current = next;
      setIdentity(current => (identityEquals(current, next) ? current : next));
    };
    window.addEventListener('claw:session-view-changed', onViewChanged);
    return () => window.removeEventListener('claw:session-view-changed', onViewChanged);
  }, []);

  // 在途请求的身份守卫：现场面板以宿主下发的 context.identity 为准；
  // 无上下文身份（异常形态）退回全局当前会话。
  const identityGuarded = () => {
    const current = contextRef.current;
    return identityEquals(readIdentity(current.identity ?? null), identity);
  };

  // 文件内容读取（openFile 与地址恢复共用）：命中即按 kind 归一为 Preview，
  // 并带回服务端解析出的绝对路径（页签拖出面板生成文件引用时使用）。
  const fetchPreviewFor = async (normalizedPath: string): Promise<{ preview: Preview; absolutePath?: string }> => {
    const response = await fetch('/protoclaw/workspace-files/read', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...identity, path: normalizedPath }),
    });
    const body = await response.json();
    if (!response.ok) throw new Error(previewErrorMessage(String(body.error || `HTTP ${response.status}`)));
    const absolutePath = typeof body.absolutePath === 'string' ? body.absolutePath : undefined;
    if (body.kind === 'image') {
      return {
        preview: { state: 'image', dataUrl: String(body.dataUrl || ''), mimeType: String(body.mimeType || '') },
        absolutePath,
      };
    }
    if (body.kind === 'office-pdf' || body.kind === 'pdf' || body.kind === 'video' || body.kind === 'audio'
      || body.kind === 'docx' || body.kind === 'xlsx') {
      const endpoint = body.kind === 'office-pdf' ? 'office-pdf' : 'raw';
      return {
        preview: {
          state: body.kind,
          url: streamedPreviewUrl(endpoint, identity, normalizedPath, body.modifiedAt, body.size),
          mimeType: String(body.mimeType || ''),
        },
        absolutePath,
      };
    }
    return { preview: { state: 'text', content: String(body.content ?? '') }, absolutePath };
  };

  // 恢复与显式打开共用读回边界。页签被关闭、重开或再次刷新后，旧读取不得写回。
  const readFileTab = async (path: string, readToken: symbol, line?: number) => {
    let read: { preview: Preview; absolutePath?: string };
    try {
      read = await fetchPreviewFor(path);
    } catch (error) {
      read = { preview: { state: 'error', message: error instanceof Error ? error.message : String(error) } };
    }
    if (!identityGuarded()) return;
    const { preview } = read;
    const navigation = line && preview.state === 'text' ? { line } : undefined;
    setFiles(current => {
      const tab = current[path];
      if (tab?.readToken !== readToken) return current;
      // 读取失败时保留页签此前已知的绝对路径（文件树条目带入 / 上次读取结果），
      // 读不出来的页签仍然可以被引用。
      return {
        ...current,
        [path]: { ...tab, preview, readToken: undefined, navigation, absolutePath: read.absolutePath || tab.absolutePath },
      };
    });
  };

  // diff 页签读取：与文件页签同一套令牌/身份守卫；切换或重开后的旧响应不得写回。
  const readDiffTab = async (tabId: string, target: DiffDescriptor, readToken: symbol, full: boolean) => {
    let preview: Preview;
    try {
      preview = { state: 'diff', diff: await fetchDiffFor(target, full) };
    } catch (error) {
      preview = { state: 'error', message: error instanceof Error ? error.message : String(error) };
    }
    if (!identityGuarded()) return;
    setFiles(current => {
      const tab = current[tabId];
      if (tab?.readToken !== readToken) return current;
      return { ...current, [tabId]: { ...tab, preview, readToken: undefined } };
    });
  };

  /**
   * 发起一次 diff 读取。keepSnapshot=true 时保留当前已显示的差异直到新结果
   * 到达（切回页签/点击当前页签刷新），避免面板闪回「正在读取」。
   */
  const startDiffRead = (tabId: string, target: DiffDescriptor, full: boolean, keepSnapshot: boolean) => {
    const readToken = Symbol();
    setFiles(current => {
      const tab = current[tabId];
      if (!tab) return current;
      return {
        ...current,
        [tabId]: {
          ...tab,
          readToken,
          diffTarget: target,
          diffFull: full,
          preview: keepSnapshot && tab.preview.state === 'diff' ? tab.preview : { state: 'loading' },
        },
      };
    });
    void readDiffTab(tabId, target, readToken, full);
  };

  const openDiffTab = (rawTarget: DiffDescriptor) => {
    if (!identity.agentId || !identity.sessionId) return;
    const target: DiffDescriptor = {
      dir: String(rawTarget.dir || '').trim(),
      path: String(rawTarget.path || '').replace(/\\/g, '/'),
      ...(rawTarget.from ? { from: String(rawTarget.from).replace(/\\/g, '/') } : {}),
      ...(rawTarget.commit ? { commit: String(rawTarget.commit).trim() } : {}),
    };
    if (!target.dir || !target.path) return;
    const tabId = diffTabId(target);
    const targetPane = panes.find(pane => pane.tabs.includes(tabId))
      ?? panes.find(pane => pane.id === activePaneId) ?? panes[0];
    if (!targetPane) return;
    const alreadyActive = targetPane.active === tabId;
    setPanes(current => current.map(pane => pane.id === targetPane.id
      ? { ...pane, tabs: pane.tabs.includes(tabId) ? pane.tabs : [...pane.tabs, tabId], active: tabId }
      : pane));
    setActivePaneId(targetPane.id);
    setFiles(current => {
      const prev = current[tabId];
      if (prev?.diffTarget) {
        return { ...current, [tabId]: { ...prev, path: target.path, diffTarget: target, name: diffTabName(target) } };
      }
      return {
        ...current,
        [tabId]: { path: target.path, name: diffTabName(target), preview: { state: 'loading' }, diffTarget: target },
      };
    });
    // 页签本就处于激活态时 activeTabId 不变，靠上面的激活 effect 触发不到本次刷新
    if (alreadyActive) startDiffRead(tabId, target, !!files[tabId]?.diffFull, true);
  };

  const requestFullDiff = (tabId: string) => {
    const tab = files[tabId];
    if (!tab?.diffTarget) return;
    startDiffRead(tabId, tab.diffTarget, true, true);
  };

  const openDiffSource = (tabId: string, line?: number) => {
    const tab = files[tabId];
    const target = tab?.diffTarget;
    if (!tab || !target) return;
    const absPath = joinDiffAbsolutePath(target.dir, tab.path);
    void openFile({ name: tab.path.split('/').pop() || tab.path, path: absPath, kind: 'file', supported: true }, line);
  };

  // 切回 diff 页签（含缓存恢复与首次打开）时重读一次；不轮询。
  // sceneTick 仅在场景状态恢复后的那次渲染变化，保证恢复出来的页签用新一帧
  // 的 files/panes 读取，而不是身份切换瞬间的旧闭包。
  const activeTabId = panes.find(pane => pane.id === activePaneId)?.active ?? '';
  useEffect(() => {
    if (!sceneReady || !activeTabId.startsWith(DIFF_TAB_PREFIX)) return;
    const tab = files[activeTabId];
    if (!tab?.diffTarget) return;
    startDiffRead(activeTabId, tab.diffTarget, !!tab.diffFull, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTabId, sceneReady, sceneTick]);

  // 身份切换：当前状态已由上面的快照 effect 存进旧 key；此处从缓存恢复
  // 新会话状态（无缓存则复位为初始单 pane 形态），并做 LRU 淘汰。
  useEffect(() => {
    if (stateKeyRef.current === identityKey) return;
    while (sessionStateCache.size > MAX_CACHED_SESSIONS) {
      const oldest = sessionStateCache.keys().next().value as string | undefined;
      if (oldest === undefined || oldest === stateKeyRef.current || oldest === identityKey) break;
      sessionStateCache.delete(oldest);
    }
    const cached = sessionStateCache.get(identityKey);
    if (cached) {
      setTree(cached.tree);
      setExpanded(cached.expanded);
      setFiles(cached.files);
      setPanes(cached.panes);
      setActivePaneId(cached.activePaneId);
      setSplitRatio(cached.splitRatio);
      setSplitDirection(cached.splitDirection ?? 'horizontal');
      setViewScales(cached.viewScales ?? {});
      nextPaneId.current = cached.nextPaneId;
    } else {
      setTree(identity.agentId && identity.sessionId ? { '': { loading: true } } : {});
      setExpanded(new Set(['']));
      setFiles({});
      setPanes([{ id: 1, tabs: [TREE_TAB], active: TREE_TAB }]);
      setActivePaneId(1);
      setSplitRatio(0.5);
      setSplitDirection('horizontal');
      setViewScales({});
      nextPaneId.current = 2;
    }
    stateKeyRef.current = identityKey;
    setSceneReady(true);
    setSceneTick(tick => tick + 1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [identityKey]);

  const loadDirectory = useCallback(async (directory: string) => {
    if (!identity.agentId || !identity.sessionId) return;
    setTree(current => ({ ...current, [directory]: { ...current[directory], loading: true, error: undefined } }));
    try {
      const response = await fetch('/protoclaw/workspace-files/list', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...identity, path: directory }),
      });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error || `HTTP ${response.status}`);
      if (!identityEquals(activeIdentityRef.current, identity)) return;
      setTree(current => ({ ...current, [directory]: { entries: body.entries } }));
    } catch (error) {
      if (!identityEquals(activeIdentityRef.current, identity)) return;
      setTree(current => ({ ...current, [directory]: { ...current[directory], loading: false, error: error instanceof Error ? error.message : String(error) } }));
    }
  }, [identity]);

  useEffect(() => {
    if (!identity.agentId || !identity.sessionId) return;
    void loadDirectory('');
  }, [identityKey, identity.agentId, identity.sessionId, loadDirectory]);

  const openFile = (entry: Entry, line?: number) => {
    if (!entry.supported || !identity.agentId || !identity.sessionId) return;
    const path = entry.path.replace(/\\/g, '/');
    const target = panes.find(pane => pane.tabs.includes(path))
      ?? panes.find(pane => pane.id === activePaneId) ?? panes[0];
    setPanes(current => current.map(pane => pane.id === target.id
      ? { ...pane, tabs: pane.tabs.includes(path) ? pane.tabs : [...pane.tabs, path], active: path } : pane));
    setActivePaneId(target.id);
    // 复用的是页签身份，不是文件内容。保留当前预览，直到本次读取完成。
    const readToken = Symbol();
    setFiles(current => ({
      ...current,
      [path]: {
        path, name: entry.name, preview: current[path]?.preview ?? { state: 'loading' }, readToken,
        // 从文件树打开时条目自带绝对路径；其他来源（对话链接）由读取结果补齐，
        // 期间保留页签此前已知的绝对路径。
        absolutePath: entry.absolutePath || current[path]?.absolutePath,
      },
    }));
    void readFileTab(path, readToken, line);
  };

  navigateRef.current = (request) => {
    const diff = request.params?.diff;
    if (diff && typeof diff === 'object' && typeof diff.dir === 'string' && typeof diff.path === 'string') {
      openDiffTab(diff);
      return;
    }
    const path = request.target.path.replace(/\\/g, '/');
    const line = request.params?.line;
    const treeEntry: Entry = { name: path.split('/').pop() || path, path, kind: 'file', supported: true };
    void openFile(treeEntry, line);
  };

  // 补投可能同步打开文件；等初始页签状态提交后再订阅，避免打开结果被初始化覆盖。
  useEffect(() => {
    if (!sceneReady) return;
    return sceneContextSource.subscribeNavigation(request => navigateRef.current(request));
  }, [sceneContextSource, sceneReady]);

  const activateTab = (paneId: number, tabId: string) => {
    const pane = panes.find(item => item.id === paneId);
    const wasActive = pane?.active === tabId;
    setPanes(current => current.map(item => item.id === paneId && item.active !== tabId ? { ...item, active: tabId } : item));
    setActivePaneId(paneId);
    // 切到别的页签由激活 effect 重读；点击当前已激活的 diff 页签时 activeTabId
    // 不变，effect 不会触发，这里直接刷新一次
    if (wasActive && tabId.startsWith(DIFF_TAB_PREFIX)) {
      const tab = files[tabId];
      if (tab?.diffTarget) startDiffRead(tabId, tab.diffTarget, !!tab.diffFull, true);
    }
  };

  const closeTab = (paneId: number, tabId: string) => {
    if (tabId === TREE_TAB) return;
    const pane = panes.find(item => item.id === paneId);
    if (!pane) return;
    setFiles(current => {
      const next = { ...current };
      delete next[tabId];
      return next;
    });
    setViewScales(current => {
      const next = { ...current };
      delete next[tabId];
      return next;
    });
    const remaining = pane.tabs.filter(id => id !== tabId);
    if (remaining.length === 0 && panes.length === 2) {
      const otherPaneId = panes.find(item => item.id !== paneId)?.id;
      setPanes(current => current.filter(item => item.id !== paneId));
      if (otherPaneId !== undefined) setActivePaneId(otherPaneId);
      return;
    }
    const fallbackActive = pane.active === tabId
      ? (pane.tabs[Math.max(0, pane.tabs.indexOf(tabId) - 1)] ?? remaining[0] ?? TREE_TAB)
      : pane.active;
    setPanes(current => current.map(item => item.id === paneId ? { ...item, tabs: remaining, active: fallbackActive } : item));
  };

  const toggleDirectory = (entry: Entry) => {
    setExpanded(current => {
      const next = new Set(current);
      if (next.has(entry.path)) next.delete(entry.path);
      else {
        next.add(entry.path);
        void loadDirectory(entry.path); // 展开即取最新目录内容
      }
      return next;
    });
  };

  const clearDragArm = () => {
    dragArmOrigin.current = null;
    dragPressTab.current = null;
  };

  const onTabPointerDown = (tabId: string) => (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || event.pointerType === 'touch'
      || (event.target instanceof Element && event.target.closest('.gen-ui-surface-tab-close'))) return;
    clearDragArm();
    dragArmOrigin.current = { x: event.clientX, y: event.clientY };
    dragPressTab.current = tabId;
  };

  useEffect(() => {
    const onPointerMove = (event: PointerEvent) => {
      lastPointer.current = { x: event.clientX, y: event.clientY };
      const origin = dragArmOrigin.current;
      if (!origin) return;
      // 左键已松开还在移动（pointercancel 之后没有 pointerup 的形态）：收掉拿起态。
      if ((event.buttons & 1) === 0) {
        clearDragArm();
        setDragReadyTab(null);
        return;
      }
      const tabId = dragPressTab.current;
      if (tabId && Math.hypot(event.clientX - origin.x, event.clientY - origin.y) >= DRAG_ARM_SLOP) {
        setDragReadyTab(tabId);
      }
    };
    const onPointerUp = () => {
      clearDragArm();
      setDragReadyTab(null);
    };
    const onPointerCancel = () => {
      // 原生拖拽启动时浏览器会取消指针流：此时 dragstart 可能还没派发，
      // 保留按下起点供它复核意图，收尾交给 pointerup / dragend。
      setDragReadyTab(null);
    };
    window.addEventListener('pointermove', onPointerMove, true);
    window.addEventListener('pointerup', onPointerUp, true);
    window.addEventListener('pointercancel', onPointerCancel, true);
    return () => {
      window.removeEventListener('pointermove', onPointerMove, true);
      window.removeEventListener('pointerup', onPointerUp, true);
      window.removeEventListener('pointercancel', onPointerCancel, true);
      clearDragArm();
    };
  }, []);

  /** 页签拖出面板时可引用的绝对路径；「文件树」页签与路径未知的页签返回 undefined。 */
  const tabReferencePath = (tabId: string) => {
    if (tabId === TREE_TAB) return undefined;
    // 以绝对路径打开的页签（对话链接）自身就是绝对路径：读取未完成或失败时也能引用。
    return files[tabId]?.absolutePath || normalizeFileReference({ path: tabId })?.path;
  };

  const onTabDragStart = (tabId: string) => (event: ReactDragEvent) => {
    // 意图复核：触发原生拖拽的那次 pointermove 已先在 window 捕获里把页签
    // 置为拿起态；这里按同一阈值再判一次，覆盖指针事件被 pointercancel
    // 截断的时序。位移不足（手抖误触）阻止拖拽，这次按下仍是普通点击。
    const origin = dragArmOrigin.current;
    const last = lastPointer.current;
    const moved = !!origin && !!last
      && Math.hypot(last.x - origin.x, last.y - origin.y) >= DRAG_ARM_SLOP;
    if (!moved) {
      event.preventDefault();
      return;
    }
    clearDragArm();
    setDragTab(tabId);
    dragStartOrigin.current = { x: event.clientX, y: event.clientY };
    event.dataTransfer.setData('text/plain', tabId);
    const referencePath = tabReferencePath(tabId);
    if (referencePath) {
      // 与文件树行拖拽同一份引用数据，聊天输入框按同一落点逻辑生成文件引用。
      event.dataTransfer.setData(FILE_REF_MIME, JSON.stringify({ path: referencePath }));
      // 面板内落点（分栏/排序）用 move，聊天输入框用 copy，两者都要放行。
      event.dataTransfer.effectAllowed = 'copyMove';
    } else {
      event.dataTransfer.effectAllowed = 'move';
    }
  };

  const moveTabToPosition = (targetPaneId: number, targetTabId: string, after: boolean) => {
    if (!dragTab || dragTab === targetTabId) return;
    const sourcePane = panes.find(pane => pane.tabs.includes(dragTab));
    const targetPane = panes.find(pane => pane.id === targetPaneId);
    if (!sourcePane || !targetPane) return;
    if (sourcePane.id === targetPaneId) {
      setPanes(current => current.map(pane => pane.id === targetPaneId
        ? { ...pane, tabs: insertTabAt(pane.tabs, dragTab, targetTabId, after) }
        : pane));
    } else {
      const sourceRemaining = sourcePane.tabs.filter(id => id !== dragTab);
      const targetTabs = insertTabAt(targetPane.tabs, dragTab, targetTabId, after);
      setPanes(current => current
        .map(pane => {
          if (pane.id === sourcePane.id) {
            return { ...pane, tabs: sourceRemaining, active: pane.active === dragTab ? (sourceRemaining[0] ?? TREE_TAB) : pane.active };
          }
          if (pane.id === targetPaneId) return { ...pane, tabs: targetTabs, active: dragTab };
          return pane;
        })
        .filter(pane => pane.tabs.length > 0));
      setActivePaneId(targetPaneId);
    }
    setDragTab(null);
    setDragOverTab(null);
    setDockHint(null);
  };

  const getRowDropPosition = (row: HTMLElement, clientX: number) => {
    const items = Array.from(row.querySelectorAll<HTMLElement>(':scope > .gen-ui-surface-tab-item'))
      .filter(item => item.dataset.tabId !== dragTab);
    if (!items.length) return null;
    const bounds = items.map(item => ({ item, rect: item.getBoundingClientRect() }));
    const slots: Array<{ tabId: string; after: boolean; edge: number }> = [];
    slots.push({ tabId: bounds[0].item.dataset.tabId ?? '', after: false, edge: bounds[0].rect.left - 1 });
    for (let index = 0; index < bounds.length - 1; index++) {
      slots.push({
        tabId: bounds[index].item.dataset.tabId ?? '',
        after: true,
        edge: (bounds[index].rect.right + bounds[index + 1].rect.left) / 2,
      });
    }
    const last = bounds[bounds.length - 1];
    slots.push({ tabId: last.item.dataset.tabId ?? '', after: true, edge: last.rect.right + 1 });
    const nearest = slots.reduce((best, slot) =>
      Math.abs(slot.edge - clientX) < Math.abs(best.edge - clientX) ? slot : best);
    const rowRect = row.getBoundingClientRect();
    return {
      tabId: nearest.tabId,
      after: nearest.after,
      // Absolute child position uses the scroll content coordinate system.
      offsetX: Math.round(nearest.edge - rowRect.left + row.scrollLeft - row.clientLeft),
    };
  };

  const keepRowPositionVisible = (row: HTMLElement, contentX: number) => {
    const left = row.scrollLeft;
    const right = left + row.clientWidth;
    if (contentX < left) row.scrollLeft = contentX;
    else if (contentX > right) row.scrollLeft = contentX - row.clientWidth;
  };

  const hasDragIntent = (event: ReactDragEvent) => {
    const origin = dragStartOrigin.current;
    if (!origin) return true;
    return Math.hypot(event.clientX - origin.x, event.clientY - origin.y) >= DRAG_INTENT_DISTANCE;
  };

  const onTabRowDragOver = (paneId: number) => (event: ReactDragEvent) => {
    if (!dragTab) return;
    if (!hasDragIntent(event)) {
      setDragOverTab(null);
      setDockHint(null);
      return;
    }
    const row = event.currentTarget as HTMLElement;
    const position = getRowDropPosition(row, event.clientX);
    if (!position?.tabId) {
      // 行内没有可参照的其他页签（典型：该栏只含被拖页签；多行时被拖
      // 页签独占一行同理）。此行不存在有效插入槽，也不允许落点——
      // 同栏单页签拖动应是无效操作，释放即取消，收尾交给 dragend。
      // 跨栏不会走到这里：目标栏不含被拖页签，其行内必有其他页签可参照。
      setDragOverTab(null);
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = 'move';
    setDockHint(null);
    keepRowPositionVisible(row, position.offsetX);
    const sourcePane = panes.find(pane => pane.tabs.includes(dragTab));
    if (sourcePane?.id === paneId) {
      const reordered = insertTabAt(sourcePane.tabs, dragTab, position.tabId, position.after);
      if (reordered.every((id, index) => id === sourcePane.tabs[index])) {
        setDragOverTab(current => current?.paneId === paneId ? current : null);
        return;
      }
    }
    const side = position.after ? 'after' : 'before';
    const rowKey = Array.from((event.currentTarget as HTMLElement).querySelectorAll<HTMLElement>(':scope > .gen-ui-surface-tab-item'))
      .map(item => item.dataset.tabId ?? '').join('\u0000');
    setDragOverTab(current => current?.paneId === paneId && current.rowKey === rowKey
      && current.tabId === position.tabId && current.side === side
      ? current
      : { paneId, rowKey, tabId: position.tabId, side, offsetX: position.offsetX });
  };

  const onTabRowDragLeave = (event: ReactDragEvent) => {
    const row = event.currentTarget as HTMLElement;
    if (event.relatedTarget instanceof Node && row.contains(event.relatedTarget)) return;
    setDragOverTab(null);
  };

  const onTabRowDrop = (paneId: number) => (event: ReactDragEvent) => {
    if (!dragTab) return;
    if (!hasDragIntent(event)) {
      // 无拖拽意图的释放：只阻止浏览器默认落点行为，不排序，收尾交给 dragend。
      event.preventDefault();
      setDragOverTab(null);
      setDockHint(null);
      return;
    }
    const position = getRowDropPosition(event.currentTarget as HTMLElement, event.clientX);
    if (position) {
      event.preventDefault();
      event.stopPropagation();
      moveTabToPosition(paneId, position.tabId, position.after);
      return;
    }
    // 行内无可参照页签（同栏单页签/独占一行）：无效落点，无事可做。
    // dragover 已不允许此类落点，这里只做防御性清理。
    setDragOverTab(null);
    setDockHint(null);
  };

  const onTabDragEnd = () => {
    clearDragArm();
    lastPointer.current = null;
    setDragReadyTab(null);
    setDragTab(null);
    setDragOverTab(null);
    setDockHint(null);
    dragStartOrigin.current = null;
  };

  const canDock = (targetPaneId: number) => {
    if (!dragTab) return false;
    const sourcePane = panes.find(pane => pane.tabs.includes(dragTab));
    if (!sourcePane) return false;
    return panes.length === 1 || sourcePane.id !== targetPaneId;
  };

  const onPaneBodyDragOver = (paneId: number) => (event: ReactDragEvent) => {
    if (!dragTab || !canDock(paneId)) return;
    if (!hasDragIntent(event)) {
      setDockHint(null);
      return;
    }
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    // 单 pane 时使用倒 T 命中区：底部二分之一向下拆分；其余区域左右拆分。
    // 双 pane 时整块对方 pane 是移动落区，不允许再拆出第三栏。
    let side: DockHint['side'] = 'center';
    if (panes.length === 1) {
      const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
      if (event.clientY >= rect.top + rect.height / 2) side = 'bottom';
      else side = event.clientX < rect.left + rect.width / 2 ? 'left' : 'right';
    }
    setDockHint(current => (current && current.paneId === paneId && current.side === side ? current : { paneId, side }));
  };

  const onPaneBodyDragLeave = (paneId: number) => (event: ReactDragEvent) => {
    if (dockHint?.paneId !== paneId) return;
    if (event.relatedTarget && (event.currentTarget as HTMLElement).contains(event.relatedTarget as Node)) return;
    setDockHint(null);
  };

  const performDock = (targetPaneId: number, side: 'left' | 'right' | 'bottom') => {
    if (!dragTab || !canDock(targetPaneId)) return;
    const sourcePane = panes.find(pane => pane.tabs.includes(dragTab));
    if (!sourcePane) return;
    if (panes.length === 1) {
      const remaining = sourcePane.tabs.filter(id => id !== dragTab);
      if (remaining.length === 0) return;
      const newPaneId = nextPaneId.current++;
      const newPane: Pane = { id: newPaneId, tabs: [dragTab], active: dragTab };
      const updatedSource: Pane = {
        ...sourcePane,
        tabs: remaining,
        active: sourcePane.active === dragTab ? remaining[0] : sourcePane.active,
      };
      setPanes(side === 'left' ? [newPane, updatedSource] : [updatedSource, newPane]);
      setSplitDirection(side === 'bottom' ? 'vertical' : 'horizontal');
      setSplitRatio(0.5);
      setActivePaneId(newPaneId);
    } else {
      const target = panes.find(pane => pane.id === targetPaneId);
      if (!target || targetPaneId === sourcePane.id) return;
      const sourceRemaining = sourcePane.tabs.filter(id => id !== dragTab);
      setPanes(current => current
        .map(pane => {
          if (pane.id === sourcePane.id) {
            return { ...pane, tabs: sourceRemaining, active: pane.active === dragTab ? (sourceRemaining[0] ?? TREE_TAB) : pane.active };
          }
          if (pane.id === targetPaneId) return { ...pane, tabs: [...pane.tabs, dragTab], active: dragTab };
          return pane;
        })
        .filter(pane => pane.tabs.length > 0));
      setActivePaneId(targetPaneId);
    }
    setDragTab(null);
    setDockHint(null);
  };

  const onDividerPointerDown = (event: ReactPointerEvent) => {
    event.preventDefault();
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  };

  const onDividerPointerMove = (event: ReactPointerEvent) => {
    if (event.buttons !== 1) return;
    const rect = paneRowRef.current?.getBoundingClientRect();
    if (!rect) return;
    const extent = splitDirection === 'horizontal' ? rect.width : rect.height;
    const coordinate = splitDirection === 'horizontal' ? event.clientX - rect.left : event.clientY - rect.top;
    if (extent === 0) return;
    setSplitRatio(clampRatio(coordinate / extent));
  };

  const onDividerPointerUp = (event: ReactPointerEvent) => {
    (event.currentTarget as HTMLElement).releasePointerCapture(event.pointerId);
  };

  const setViewScale = useCallback((tabId: string, next: ViewScale) => {
    setViewScales(current => {
      const previous = current[tabId];
      if (previous && previous.kind === next.kind
        && (previous.kind === 'fit' || (next.kind === 'fixed' && Math.abs(previous.scale - next.scale) < 0.001))) {
        return current;
      }
      return { ...current, [tabId]: next };
    });
  }, []);

  const renderTreeEntries = (directory: string, depth = 0): ReactNode => {
    const node = tree[directory];
    if (node?.entries?.length) {
      return node.entries.map(entry => (
        <div key={entry.path}>
          <button
            className={`wf-entry ${entry.kind === 'directory' ? 'wf-directory' : ''} ${!entry.supported && entry.kind === 'file' ? 'wf-unsupported' : ''}`}
            style={{ paddingLeft: `${8 + depth * 14}px` }}
            disabled={entry.kind === 'file' && !entry.supported && !entry.absolutePath}
            draggable={!!entry.absolutePath}
            onDragStart={event => {
              if (!entry.absolutePath) return;
              event.dataTransfer.setData(FILE_REF_MIME, JSON.stringify({
                path: entry.absolutePath, ...(entry.kind === 'directory' ? { kind: 'directory' } : {}),
              }));
              event.dataTransfer.effectAllowed = 'copy';
            }}
            title={!entry.supported && entry.kind === 'file' ? '此文件类型暂不支持预览，可拖到聊天框引用' : entry.path}
            onClick={() => entry.kind === 'directory' ? toggleDirectory(entry) : void openFile(entry)}
          >
            <span className="wf-entry-icon" aria-hidden="true">
              {entry.kind === 'directory'
                ? (expanded.has(entry.path) ? <FolderOpenIcon size={16} /> : <FolderCloseIcon size={16} />)
                : <FileTypeIcon path={entry.name} size={16} />}
            </span>
            <span className="wf-entry-name">{entry.name}</span>
          </button>
          {entry.kind === 'directory' && expanded.has(entry.path) && renderTreeEntries(entry.path, depth + 1)}
        </div>
      ));
    }
    const depthPadding = `${8 + depth * 14}px`;
    if (node?.loading) return <div className="wf-tree-state" style={{ paddingLeft: depthPadding }}>加载中…</div>;
    if (node?.error) return <button className="wf-tree-state wf-retry" style={{ paddingLeft: depthPadding }} onClick={() => void loadDirectory(directory)}>读取失败，点击重试</button>;
    return <div className="wf-tree-state" style={{ paddingLeft: depthPadding }}>{directory ? '空目录' : '暂无内容'}</div>;
  };

  const renderTabContent = (tabId: string, active: boolean) => {
    if (tabId === TREE_TAB) {
      return <div className="wf-tree">
        {identity.agentId && identity.sessionId ? renderTreeEntries('') : <div className="wf-tree-state">未选择会话</div>}
      </div>;
    }
    const file = files[tabId];
    if (!file) return <div className="wf-empty">页签已失效</div>;
    return (
      <FileView
        file={file}
        tabId={tabId}
        active={active}
        view={viewScales[tabId] ?? FIT_VIEW}
        onScaleChange={setViewScale}
        onOpenDiffSource={line => openDiffSource(tabId, line)}
        onRequestFullDiff={() => requestFullDiff(tabId)}
      />
    );
  };

  return (
    <div className={`wf-panel${dragTab ? ' is-dragging' : ''}`}>
      <div className={`wf-pane-row${splitDirection === 'vertical' ? ' is-vertical' : ''}`} ref={paneRowRef}>
        {panes.map((pane, index) => (
          <Fragment key={pane.id}>
            {index > 0 && (
              <div
                className={`wf-divider${splitDirection === 'vertical' ? ' is-horizontal' : ''}`}
                role="separator"
                aria-orientation={splitDirection === 'horizontal' ? 'vertical' : 'horizontal'}
                title={`拖动调整分栏${splitDirection === 'horizontal' ? '宽度' : '高度'}`}
                onPointerDown={onDividerPointerDown}
                onPointerMove={onDividerPointerMove}
                onPointerUp={onDividerPointerUp}
              />
            )}
            <section
              className="wf-pane"
              style={{ flex: panes.length === 2 ? `0 0 ${(index === 0 ? splitRatio : 1 - splitRatio) * 100}%` : '1 1 0%' }}
            >
              <div
                ref={element => { tabstripRefs.current.set(pane.id, element); }}
                className={`settings-tab-bar gen-ui-surface-tabs wf-tabstrip${(tabRows[pane.id]?.length ?? 1) > 1 ? ' is-multi' : ''}`}
                role="tablist"
                aria-label="文件面板页签"
              >
                {(tabRows[pane.id] ?? [pane.tabs]).map(row => (
                  <div
                    className="wf-tab-row"
                    key={row.join('\u0000')}
                    onDragOver={onTabRowDragOver(pane.id)}
                    onDragLeave={onTabRowDragLeave}
                    onDrop={onTabRowDrop(pane.id)}
                  >
                    {row.map(tabId => renderTab(pane, tabId))}
                    {dragOverTab?.paneId === pane.id
                      && dragOverTab.rowKey === row.join('\u0000')
                      && dragTab !== dragOverTab.tabId && (
                        <span
                          className="wf-tab-row-drop-indicator"
                          style={{ left: `${dragOverTab.offsetX}px` }}
                          aria-hidden="true"
                        />
                      )}
                  </div>
                ))}
              </div>
              <div
                className={`wf-pane-body${dockHint?.paneId === pane.id ? ' is-docking' : ''}`}
                onDragOver={onPaneBodyDragOver(pane.id)}
                onDragLeave={onPaneBodyDragLeave(pane.id)}
                onDrop={event => {
                  event.preventDefault();
                  if (!dragTab || !hasDragIntent(event)) {
                    setDockHint(null);
                    return;
                  }
                  if (dockHint?.paneId === pane.id && dockHint.side !== 'center' && dockHint.side !== 'top') {
                    performDock(pane.id, dockHint.side);
                  } else if (dockHint?.paneId === pane.id && dockHint.side === 'center') performDock(pane.id, 'right');
                  else setDockHint(null);
                }}
              >
                {pane.tabs.map(tabId => (
                  <div
                    key={tabId}
                    role="tabpanel"
                    className="wf-tab-page"
                    style={pane.active === tabId ? undefined : { display: 'none' }}
                  >
                    {renderTabContent(tabId, pane.active === tabId)}
                  </div>
                ))}
                {dockHint?.paneId === pane.id && <div className="wf-dock-scrim" aria-hidden="true" />}
                {dockHint?.paneId === pane.id && (
                  <div className={`wf-dock-hint wf-dock-${dockHint.side}`} role="status" data-drop-active>
                    <div className="wf-dock-card">
                      <svg className="wf-dock-glyph" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                        <rect x="3" y="3" width="18" height="18" rx="2" stroke="currentColor" strokeWidth="1.5" />
                        <rect
                          x={dockHint.side === 'right' || dockHint.side === 'center' ? 12.5 : 4.5}
                          y={dockHint.side === 'bottom' ? 12.5 : '4.5'}
                          width={dockHint.side === 'center' ? 15 : 7}
                          height={dockHint.side === 'bottom' ? 7 : '15'}
                          rx="1"
                          fill="currentColor"
                          fillOpacity="0.45"
                        />
                      </svg>
                      <span className="wf-dock-label">
                        {dockHint.side === 'center'
                          ? '移动到此分栏'
                          : `停靠到${dockHint.side === 'bottom' ? '下方' : dockHint.side === 'left' ? '左侧' : '右侧'}`}
                      </span>
                    </div>
                  </div>
                )}
              </div>
            </section>
          </Fragment>
        ))}
      </div>
    </div>
  );
}

declare global {
  interface Window {
    getCurrentSessionViewIdentity?: () => { agentId?: string; sessionId?: string } | null;
    readCurrentSessionViewState?: () => { sessionMeta?: { openDirectory?: string } } | null;
    renderMarkdown?: (text: string) => string;
    hljs?: {
      getLanguage?: (name: string) => unknown;
      highlight?: (code: string, options: { language: string }) => { value?: string };
    };
  }
}

export function mount(host: HTMLElement, panelContext: PanelContext, sceneContextSource: SceneContextSource) {
  if (!document.getElementById('workspace-files-style')) {
    const style = document.createElement('style');
    style.id = 'workspace-files-style';
    style.textContent = cssText;
    document.head.append(style);
  }
  const root = createRoot(host);
  root.render(<WorkspaceFiles panelContext={panelContext} sceneContextSource={sceneContextSource} />);
  return () => root.unmount();
}
