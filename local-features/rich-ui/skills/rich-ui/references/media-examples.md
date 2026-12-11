# 图文推荐与媒体

- **左图右文推荐**：`entity-list` 的 `layout: "feature"` 在每行展示缩略图、完整说明、徽章和来源链接。点标题或缩略图看详情，点来源链接才打开外站。只需快速扫描一组名称时，省略 `layout` 或用 `compact`。
- **单张详情卡**：用 `entity-ref` 引用同一个实体库中的 `id`。一组短卡片横向浏览用 `carousel`；只是切换同组图片，用 `image-group`。
- **媒体**：用可直接访问的 HTTP(S) 图片、音频或视频文件，不填站点播放页。图片说明它展示什么，视频和音频不会自动播放。

## 左图右文的推荐列表

假设用户问「研究对话内界面该先看哪个项目？」正文可以先说：「想看完整的生成式界面演示，从 Open Intelligent UI 开始；如果首要目标是把富组件接进已有 Markdown 回复，先看 dsh-rich-ui。」随后用下面的图文列表给出画面和可访问的仓库，不再另列一份相同信息。只有用户还要按接入成本、技术栈等共同维度逐项比较时，才加表格；表格只放可核实的对照项。

```rich-ui
{
  "version":1,
  "entities":[
    {"id":"openui","kind":"参考项目","title":"Open Intelligent UI","thumbShape":"landscape","image":"https://raw.githubusercontent.com/thesysdev/open-intelligent-ui/068982d3135664386641faab7f2c31feebb1969f/docs/openui-chatgpt-comparison.jpg","description":"看声明式组件怎样组合成一份可交互的回答。","badge":{"label":"优先研究","tone":"success"},"sources":[{"title":"GitHub 仓库","url":"https://github.com/thesysdev/open-intelligent-ui"}]},
    {"id":"dsh","kind":"参考项目","title":"dsh-rich-ui","thumbShape":"landscape","image":"https://raw.githubusercontent.com/kyoukisu/dsh-rich-ui/f0ac4e1f85ed3ea799f348cb8f7e6057889a3d1f/docs/images/apps-desktop.png","description":"看图文推荐、指标看板怎样嵌入 Markdown 回复。","sources":[{"title":"GitHub 仓库","url":"https://github.com/kyoukisu/dsh-rich-ui"}]}
  ],
  "nodes":[{"type":"entity-list","layout":"feature","entityIds":["openui","dsh"]}]
}
```

## 单张详情卡与横滑卡片

下面的 `entity-ref` 可单独使用，也可放进横滑列表。本例中的两种方案是假设示例。

```rich-ui
{
  "version":1,
  "entities":[{"id":"parallel","kind":"切换方案","title":"并行验证","subtitle":"先验证，再切换","facts":[{"label":"适用条件","value":"新旧流程可以同时运行"}],"description":"先对照同一批输入的产出，再决定是否切换。"}],
  "nodes":[{"type":"carousel","children":[
    {"type":"entity-ref","entityId":"parallel"},
    {"type":"card","title":"小范围试用","children":[{"type":"text","content":"先给一小组用户使用，收集反馈后再扩大。"}]},
    {"type":"card","title":"直接切换","children":[{"type":"text","content":"只在已验证回退路径且影响范围明确时考虑。"}]}
  ]}]
}
```

## 单张配图和可翻页画廊

用单图突出一张关键图；只有多张图确实值得对照时才用画廊。`presentation: "gallery"` 在正文显示一张并提供翻页；改为 `"button"` 则点击按钮才打开图片浏览器。

```rich-ui
{
  "version":1,
  "initialState":{"view":"image"},
  "nodes":[{"type":"tabs","stateKey":"view","tabs":[
    {"id":"image","label":"单张配图","children":[{"type":"image","src":"https://raw.githubusercontent.com/kyoukisu/dsh-rich-ui/f0ac4e1f85ed3ea799f348cb8f7e6057889a3d1f/docs/images/apps-desktop.png","alt":"软件推荐列表的左图右文布局","caption":"一张图展示推荐列表的左右布局。"}]},
    {"id":"gallery","label":"翻页画廊","children":[{"type":"image-group","alt":"dsh-rich-ui 示例截图","presentation":"gallery","items":[
      {"src":"https://raw.githubusercontent.com/kyoukisu/dsh-rich-ui/f0ac4e1f85ed3ea799f348cb8f7e6057889a3d1f/docs/images/dashboard-desktop.png","alt":"对话中的指标、趋势图和表格","caption":"数据看板"},
      {"src":"https://raw.githubusercontent.com/kyoukisu/dsh-rich-ui/f0ac4e1f85ed3ea799f348cb8f7e6057889a3d1f/docs/images/layers-desktop.png","alt":"对话中的架构分层和代码示例","caption":"技术讲解"}
    ]}]}
  ]}]
}
```

## 音频和视频播放器

```rich-ui
{
  "version":1,
  "nodes":[
    {"type":"video","title":"花朵短片","caption":"来源：MDN 媒体示例。","src":"https://mdn.github.io/shared-assets/videos/flower.mp4"},
    {"type":"audio","title":"Viper 音频片段","caption":"来源：MDN Web Audio 示例。","src":"https://mdn.github.io/webaudio-examples/audio-analyser/viper.mp3"}
  ]
}
```
