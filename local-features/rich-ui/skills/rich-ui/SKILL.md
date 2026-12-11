---
name: rich-ui
description: 在助手回复中输出对话内 Rich UI：用图表展示趋势，用表格或可展开卡片比较方案，用流程图讲解步骤，或用滑块和选项制作即时试算。
---

# 对话内 Rich UI

在助手回复正文中输出一个闭合的 `rich-ui` 代码块。块内是单个 JSON 对象，包含 `"version": 1` 和 `"nodes": [...]`；每个节点用 `type` 选择组件。其余正文照常用 Markdown。不要把代码块包在另一个代码块里，也不要在 JSON 里加注释、尾逗号或组件未声明的字段。Claw 在代码块闭合后渲染；无效内容会显示为普通代码。

## 先选表达方式

- 看趋势或量级差异：用折线图或柱状图。给数据加单位；如果一个数字就能回答，就直接写数字。
- 比较多个属性：用表格。选项各有独立详情、用户无需同时展开时，用 `entity-list`；步骤顺序或分层关系是重点时，用 `diagram` 或 `layers`。
- 需要自己试参数：用 `slider`、`select` 等绑定数值或选项，再用 `computed` 或图表展示变化。遇到确认、审批或需要根据用户输入继续执行的任务，用 `ask_user_choice` 或请用户在聊天中答复。Rich UI 控件的值只在浏览器内使用，不会发给助手；不输出 `send-message` 按钮。
- 有可核实且能帮助理解的图片时，用带替代文本的图片或画廊。不要编造媒体地址、数据或引用。

把结论、数据口径和必要来源放在普通正文里。一个块解决一个阅读或操作目标；优先用浅层结构，避免把整篇回答塞进容器，或在文字、表格、图表里逐项重复同一数据。

## 可以照用的格式

例如，正文先说明「下图比较本周三次构建；周五比周一少用 35 秒」，再输出：

```rich-ui
{
  "version": 1,
  "nodes": [
    {"type":"chart","kind":"bar","unit":"秒","data":[
      {"label":"周一","value":145}, {"label":"周三","value":128}, {"label":"周五","value":110}
    ]}
  ]
}
```

试算例：正文说明「按每次 2 元试算，不含固定费用」。给控件一个 `stateKey`，在 `initialState` 指定合法初值，用 `{ "state": "键名" }` 读值。表达式是 JSON，不写 JavaScript。

```rich-ui
{
  "version": 1,
  "initialState": {"builds":100},
  "nodes": [
    {"type":"slider","stateKey":"builds","label":"每月构建次数","min":0,"max":500,"step":10},
    {"type":"computed","label":"预计月费（元）","expr":{"op":"mul","args":[{"state":"builds"},2]}}
  ]
}
```

其他组件、字段和本地动作见 [组件字段参考](references/components.md)。如果无法用已支持的组件可靠表达，就用普通 Markdown；不要用未知节点或字段凑效果。
