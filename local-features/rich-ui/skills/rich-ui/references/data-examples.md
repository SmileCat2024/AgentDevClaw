# 数据与技术讲解

下面的数字都是演示数据。指标卡突出重要数字，进度条回答「已完成多少」，状态徽章回答「目前是什么状态」。用 `grid` 在同一行比较数字，用 `stack` 让一组相关信息纵向排列。

## 指标、进度和状态

```rich-ui
{
  "version": 1,
  "nodes": [
    {"type":"grid","columns":2,"children":[
      {"type":"stat","label":"打包耗时","value":"48 秒","delta":-20,"deltaLabel":"较上个版本","tone":"success","icon":"clock"},
      {"type":"stat","label":"产物大小","value":"12 MB","hint":"压缩后体积","icon":"package"}
    ]},
    {"type":"stack","gap":8,"children":[
      {"type":"progress","label":"发布检查","value":9,"max":12,"tone":"accent"},
      {"type":"row","children":[{"type":"status","label":"构建通过","tone":"success"},{"type":"status","label":"等待复核","tone":"warning"}]}
    ]}
  ]
}
```

## 多系列面积图、折线图和散点图

面积图适合突出量的变化；要比较两个系列的走势、又不想让填充遮挡，用折线图。同一张图里的系列用同一单位。散点图用成对数值，不把点的排列当成时间顺序。环形图显示整量的构成，给各分类提供可相加的同口径数值。

```rich-ui
{
  "version": 1,
  "initialState":{"view":"area"},
  "nodes":[{"type":"tabs","stateKey":"view","tabs":[
    {"id":"area","label":"量的变化","children":[{"type":"chart","kind":"area","caption":"每日构建耗时","unit":"分钟","categories":["周一","周二","周三","周四"],"series":[{"label":"原流程","values":[60,55,63,57]},{"label":"试用流程","values":[48,43,49,45]}]}]},
    {"id":"line","label":"趋势比较","children":[{"type":"chart","kind":"line","unit":"分钟","categories":["周一","周二","周三","周四"],"series":[{"label":"原流程","values":[60,55,63,57]},{"label":"试用流程","values":[48,43,49,45]}]}]},
    {"id":"scatter","label":"样本分布","children":[{"type":"chart","kind":"scatter","xUnit":"个文件","unit":"秒","points":[{"x":4,"y":30,"label":"样本 A"},{"x":8,"y":42,"label":"样本 B"},{"x":13,"y":49,"label":"样本 C"},{"x":6,"y":63,"label":"样本 D"}]}]},
    {"id":"donut","label":"耗时构成","children":[{"type":"chart","kind":"donut","unit":"秒","data":[{"label":"编译","value":32},{"label":"测试","value":24},{"label":"打包","value":12}]}]}
  ]}]
}
```

## 可筛选表格

点列标题排序；搜索框匹配行内数据。用状态列展示结论，用进度列展示比例。

```rich-ui
{
  "version":1,
  "nodes":[{"type":"table","caption":"发布检查 · 演示数据","sortable":true,"filterable":true,"filterPlaceholder":"搜索模块或状态",
    "columns":[{"key":"area","label":"模块"},{"key":"state","label":"状态","format":"status","tones":{"通过":"success","待复核":"warning"}},{"key":"done","label":"完成度","format":"progress","max":100}],
    "rows":[{"area":"对话渲染","state":"通过","done":100},{"area":"文件面板","state":"待复核","done":75}]}]
}
```

## 流程、职责分层和代码

用 `diagram` 表达先后，用 `layers` 表达包含关系，不必在同一个回答里同时画两张讲同一件事的图。下面用页签分开演示。`connector` 标注进入该步的箭头，`depth` 表达缩进，不代表任意连线。

```rich-ui
{
  "version":1,
  "initialState":{"view":"flow"},
  "nodes":[{"type":"tabs","stateKey":"view","tabs":[
    {"id":"flow","label":"处理顺序","children":[{"type":"diagram","direction":"vertical","steps":[{"id":"read","label":"读取消息"},{"id":"parse","label":"校验富文本UI 块","connector":"识别到闭合块","depth":1},{"id":"show","label":"渲染到回复中","connector":"校验通过","tone":"success"}]}]},
    {"id":"layers","label":"职责分层","children":[{"type":"layers","layers":[{"title":"对话界面","icon":"image","layers":[{"title":"消息正文","items":[{"label":"普通 Markdown"},{"label":"富文本UI 块"}]}]},{"title":"浏览器交互","detail":"排序、筛选和试算在本地完成"}]}]},
    {"id":"code","label":"代码示例","children":[{"type":"meta","items":[{"text":"JavaScript","icon":"package"},{"text":"仅示例，不执行","icon":"clock"}]},{"type":"code","language":"javascript","title":"计算并行耗时","lineNumbers":true,"code":"function elapsed(build, test, pack) {\n  return Math.max(build, test) + pack;\n}"}]}
  ]}]
}
```
