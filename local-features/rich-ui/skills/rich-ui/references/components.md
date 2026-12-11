# 富文本UI 组件字段参考

根对象包含 `version: 1` 和 `nodes`，可选 `title`、`initialState` 和 `entities`。每个节点包含 `type`，可选唯一 `id`。以下字段中 `?` 表示可省略，字段外不要再加自定义属性。状态键、表格列键和 ID 用英文字母或 `_` 开头，可含数字与 `-`；给用户看的名称放在 `label` 或 `title`。URL 使用实际存在的 HTTP(S) 地址，不嵌入凭据。`Expr` 是字符串、数值、布尔、`null`，或下面的状态表达式。

## 数据与说明

| `type` | 关键字段 | 可选字段 |
| --- | --- | --- |
| `stat` | `label`, `value: Expr` | `delta: Expr`（数字视作百分比变化，字符串原样显示）、`deltaLabel`, `hint`, `icon`, `tone`（`success/warning/danger/accent`） |
| `progress` | `value: Expr` | `max`（默认 100）、`label`, `tone`, `showValue` |
| `status` | `label` | `tone` |
| `chart` | `kind` 和一组数据，见下 | `caption`, `unit`，散点图可加 `xUnit` |
| `table` | `columns: [{key,label}]`, `rows: [{列键: Expr}]` | `caption`, `sortable`, `filterable`, `empty`；启用筛选后可用 `filterPlaceholder` |
| `diagram` | `steps: [{id,label,detail?,connector?,tone?,depth?}]` | `direction`（`horizontal/vertical`）、`caption`。最多 12 步；`connector` 标在进入该步的箭头上，`depth` 为 0、1 或 2 |
| `layers` | `layers: [{title,detail?,icon?,tone?,items?,layers?}]` | `caption`。每层可用 `items: [{label,detail?,icon?,tone?}]` 或嵌套 `layers`，不要同时使用 |
| `meta` | `items: [{text,icon?}]` | — |
| `text` | `content: Expr` | `variant`（`body/title/subtitle/caption`） |
| `callout` | `content: Expr` | `title`, `tone`（`info/success/warning/error`） |
| `code` | `code` | `language`, `title`, `lineNumbers` |
| `divider` | — | `label` |
| `icon` | `name` | `size`, `tone` |

- 图表：`bar/line/area/donut` 用 `data: [{label,value: Expr}]`。柱状、折线和面积图的多系列写法是 `categories: ["分类 A", "分类 B"]` 加 `series: [{"label":"组 A","values":[12,20]}]`，不再写 `data`；每组值数量与分类一致，最多 6 组。`scatter` 只用 `points: [{x,y,label?}]`，坐标必须是数值，最多 200 点。
- 表格：行键对应 `columns[].key`，单元格只能是值或表达式，不能放节点。列可选 `align`（`left/right/center`）和 `format`（`text/number/status/progress`）；`tones` 配合 `format: "status"`，将显示值映射到语义色（不含 `default`）；`max` 和 `tone` 只用于 `format: "progress"`。`filterPlaceholder` 需要同时设置 `filterable: true`。
- `text.content` 和 `callout.content` 支持少量行内标记：`**重点**`、反引号代码、HTTP(S) Markdown 链接，以及 `[[entityId]]`（点开已声明的实体）。普通段落、标题、列表和多行说明优先写在块外的 Markdown 中。不在字段里嵌套 HTML 或完整 Markdown。
- `icon.tone` 支持 `default/muted/success/warning/danger/info/accent`；`status`、流程步骤和分层条目不填 `default`，用省略表示默认效果。`progress.tone` 和进度列只支持 `success/warning/danger/info/accent`。示例图标名：`clock`、`package`、`calendar-days`、`circle-check`、`image`。不用自定义颜色或 CSS。

## 布局、媒体与详情

| `type` | 关键字段 | 可选字段 |
| --- | --- | --- |
| `stack`, `row`, `grid`, `card` | `children`（节点数组） | `title`, `gap`；`row/grid` 可用整数 `columns` |
| `popover` | `label`, `children` | — |
| `tooltip` | `label`, `text` | — |
| `carousel` | `children` | — |
| `image` | `src`, `alt` | `caption` |
| `image-group` | `alt`，另选 `items: [{src,alt,caption?}]` 或 `src: [URL]` | `label`, `presentation`（`gallery/button`） |
| `video` | `src` | `poster`, `title`, `caption` |
| `audio` | `src` | `title`, `caption` |
| `entity-list` | `entityIds`（引用根对象 `entities` 中的 ID） | `layout`（`compact/feature`） |
| `entity-ref` | `entityId`（引用根对象 `entities` 中的 ID） | — |

方案独立成组时，让列表保持简洁，把细节放到可点开的详情里：

```rich-ui
{
  "version": 1,
  "entities": [
    {"id":"parallel","kind":"方案","title":"并行验证","subtitle":"不中断原流程","description":"先对照新旧流程的产出，再切换默认路径。","facts":[{"label":"代价","value":"验证期要运行两套流程"}]},
    {"id":"direct","kind":"方案","title":"直接切换","subtitle":"步骤更少","description":"先确认有可用的回退版本，切换后立即验证。"}
  ],
  "nodes": [{"type":"entity-list","entityIds":["parallel","direct"]}]
}
```

每项实体必填 `id/kind/title`。可选 `subtitle`, `description`, `facts: [{label,value}]`（`value` 是普通值），`image`、`images`（URL 或 `{src,alt,caption?}`）、`cast: [{name,role?,image?}]`、`sources: [{title,url}]`、`related`（实体 ID）、`badge: {label,tone?}`、`thumbShape`（`poster/square/landscape`）、`galleryLayout`（`paired/single`）。

## 本地交互

| `type` | 关键字段 | 可选字段或初值规则 |
| --- | --- | --- |
| `slider` | `stateKey`, `min`, `max` | `label`, `step`（默认 1）；初值须在范围内且落在从 `min` 开始的步长上 |
| `input` | `stateKey` | `label`, `placeholder`, `inputType`（`text/number/date`）；日期初值用 `YYYY-MM-DD` 或空字符串 |
| `select`, `radio`, `segmented` | `stateKey`, `options: [{label,value}]` | `label`；`radio` 可加 `layout`（`row/column`）；初值取选项中的某个非 `null` 值 |
| `checkbox` | `stateKey`, `label` | 初值用布尔值 |
| `switch` | `stateKey` | `label`；初值用布尔值 |
| `tabs` | `stateKey`, `tabs: [{id,label,children,icon?}]` | 初值为某个页签 `id` |
| `computed` | `expr: Expr` | `label` |
| `conditional` | `when: Expr`, `children` | `elseChildren` |
| `button` | `label`, `action` | `variant`（`primary/secondary/ghost`）、`disabled: Expr` |

状态存在根对象 `initialState`。控件共享同一 `stateKey` 时，必须接受同一组值（包括类型、范围和步长）；普通试算优先让每个输入有一个独立的键。数值、文本、条件、常见图表数据和表格单元格可读取状态；标签、布局和媒体地址用固定值。

表达式示例：`{"state":"count"}` 读值，`{"op":"mul","args":[{"state":"count"},2]}` 计算。可用 `add/sub/mul/div/mod/pow/min/max/abs/round/floor/ceil`、`eq/ne/gt/gte/lt/lte`、`and/or/not`、`concat/format`。`round` 的第二项可指定小数位数；`format` 第一个参数是模板，`{0}`、`{1}` 分别对应后续第一个、第二个值。给表达式明确的初值和合法输入范围，避免除以零。

按钮动作：

| `action` | 用户点击后 |
| --- | --- |
| `{type:"set",key,value:Expr}` | 写入该键；给控件写入时，值须符合它的类型、范围或选项。 |
| `{type:"toggle",key}` | 切换该键的布尔值；用布尔初值。 |
| `{type:"reset"}` | 恢复当前块的初始状态，不影响其他块。 |
| `{type:"open-entity",entityId}` / `{type:"close-entity"}` | 打开指定实体的详情或关闭当前详情；实体须在当前块的 `entities` 中声明。 |
| `{type:"copy",text:Expr}` | 把可见内容或摘要复制到剪贴板，取决于客户端权限。 |
| `{type:"open-url",url}` | 打开指定的 HTTP(S) 链接。 |

上述写法是字段速查，实际代码块内使用合法 JSON。按钮标签写明结果，如「复制摘要」，不要用暗示提交的标签给本地动作命名。这些动作不向助手发送输入、选择或确认；不用富文本UI 收集凭据，或代替聊天答复和 `ask_user_choice`。
