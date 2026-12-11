# 表单与本地交互

用控件做本地试算、切换视图或整理预览，不用它收集要交给助手的答复。把初值放在 `initialState`，输入用 `stateKey` 写入，预览用 `{ "state": "键名" }` 读取。同一块内的控件和结果共享状态；不同块各自独立。需要实际确认时请用户回复或用 `ask_user_choice`。

## 调一个参数，同时看数字和图形

假设用户要比较两种构建方式。正文交代假设：编译固定 10 分钟，测试耗时可调，打包固定 5 分钟。一个滑块就够，不必做表单。数字回答「节省多久」，柱状图回答「两种方式各要多久」。试着把测试耗时从 15 改成 5，节省时间应从 10 分钟降到 5 分钟。

```rich-ui
{
  "version":1,
  "initialState":{"testMinutes":15},
  "nodes":[
    {"type":"slider","stateKey":"testMinutes","label":"测试耗时（分钟）","min":0,"max":40,"step":1},
    {"type":"computed","label":"并行节省（分钟）","expr":{"op":"min","args":[10,{"state":"testMinutes"}]}},
    {"type":"chart","kind":"bar","caption":"总耗时","unit":"分钟","data":[
      {"label":"串行","value":{"op":"add","args":[15,{"state":"testMinutes"}]}},
      {"label":"并行","value":{"op":"add","args":[5,{"op":"max","args":[10,{"state":"testMinutes"}]}]}}
    ]}
  ]
}
```

## 组合表单：编辑、预览、复制

少量互斥选项用单选或分段按钮；选项较多、需要节省版面时用下拉框。开关用于开启或关闭一项设置，复选框适合逐项勾选。文本、数字和日期用同一个 `input` 节点，通过 `inputType` 区分。日期初值写成 `YYYY-MM-DD`。

这个示例里的报表安排只是预览。改完输入后查看摘要；「复制摘要」只写剪贴板（客户端须允许），不提交安排。

```rich-ui
{
  "version":1,
  "initialState":{"project":"前端周报","date":"2026-12-18","copies":2,"format":"PDF","scope":"摘要","channel":"团队","showPreview":true,"includeNotes":false},
  "nodes":[
    {"type":"grid","columns":2,"children":[
      {"type":"input","stateKey":"project","label":"报表名称","inputType":"text"},
      {"type":"input","stateKey":"date","label":"归档日期","inputType":"date"},
      {"type":"input","stateKey":"copies","label":"导出份数","inputType":"number"},
      {"type":"select","stateKey":"format","label":"文件格式","options":[{"label":"PDF","value":"PDF"},{"label":"Markdown","value":"Markdown"},{"label":"纯文本","value":"纯文本"}]}
    ]},
    {"type":"radio","stateKey":"scope","label":"内容范围","layout":"row","options":[{"label":"摘要","value":"摘要"},{"label":"完整报告","value":"完整报告"}]},
    {"type":"segmented","stateKey":"channel","label":"阅读对象","options":[{"label":"团队","value":"团队"},{"label":"个人","value":"个人"}]},
    {"type":"switch","stateKey":"showPreview","label":"显示摘要预览"},
    {"type":"checkbox","stateKey":"includeNotes","label":"预览中标记附带备注"},
    {"type":"conditional","when":{"state":"showPreview"},"children":[
      {"type":"divider","label":"预览"},
      {"type":"computed","label":"报表摘要","expr":{"op":"format","args":["{0} · {1} · {2} · {3} 份 · {4} · {5}",{"state":"project"},{"state":"date"},{"state":"format"},{"state":"copies"},{"state":"scope"},{"state":"channel"}]}},
      {"type":"conditional","when":{"state":"includeNotes"},"children":[{"type":"callout","tone":"info","content":"此预览标记为附带备注。"}]}
    ]},
    {"type":"row","children":[
      {"type":"button","label":"复制摘要","variant":"primary","disabled":{"op":"eq","args":[{"state":"project"},""]},"action":{"type":"copy","text":{"op":"format","args":["{0} · {1} · {2} · {3} 份 · {4} · {5}",{"state":"project"},{"state":"date"},{"state":"format"},{"state":"copies"},{"state":"scope"},{"state":"channel"}]}}},
      {"type":"button","label":"恢复默认","variant":"secondary","action":{"type":"reset"}}
    ]}
  ]
}
```

## 小提示、浮层和本地按钮

短术语解释用 `tooltip`（悬停或键盘聚焦）；点击后才展开带标题或多段内容的说明用 `popover`。重要限制直接写在正文，别只放在浮层里。下面的按钮只改演示状态或打开公开文档。

```rich-ui
{
  "version":1,
  "initialState":{"showDetail":false,"view":"摘要"},
  "nodes":[
    {"type":"text","variant":"subtitle","content":"构建报告"},
    {"type":"row","children":[
      {"type":"icon","name":"clock","size":16,"tone":"muted"},
      {"type":"tooltip","label":"P95 是什么？","text":"95% 的样本不超过这个耗时。"},
      {"type":"popover","label":"查看统计口径","children":[{"type":"text","content":"样本是本周构建，单位为秒。取消的构建不计入。"}]}
    ]},
    {"type":"computed","label":"当前视图","expr":{"state":"view"}},
    {"type":"conditional","when":{"state":"showDetail"},"children":[{"type":"text","variant":"caption","content":"这是可切换的本地说明。"}]},
    {"type":"row","children":[
      {"type":"button","label":"切换说明","action":{"type":"toggle","key":"showDetail"}},
      {"type":"button","label":"标记已阅","disabled":{"op":"eq","args":[{"state":"view"},"已阅"]},"action":{"type":"set","key":"view","value":"已阅"}},
      {"type":"button","label":"打开 MDN 文档","variant":"ghost","action":{"type":"open-url","url":"https://developer.mozilla.org/"}}
    ]}
  ]
}
```
