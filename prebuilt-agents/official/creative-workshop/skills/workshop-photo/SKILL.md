---
name: workshop-photo
description: 用 PhotoCraft 制作或修改分层海报、插图和图片，检查画面、保存工作稿、桌面交接与导出。
---

## 先认准作品

- 新作以最终输出像素确定画布。例：photo_new({"name":"poster.pcraft","width":1200,"height":800})。已有工程用 photo_open，默认另存工作稿；只有用户明确要改原件才传 inPlace。继续改稿先 photo_inspect，看清文档、活动层和选区，别重建。接续后若没有活动文档，核实最近保存的文件再打开。
- 缺授权时请用户在所属项目的项目页点目录按钮，选「授权 PhotoCraft 读写此目录」。不要自行写授权记录、改连接或换另一套引擎。PhotoCraft 缺了就调 workshop_prepare（engine 填 photo）装上再重试。装不上时按错误里的提示用命令行从官方发布页下载，解压后用 workshop_configure 填上 photocraft-cli.exe 的路径；或请用户在工坊首页点「下载」。

## 从构图到改稿

1. 用 read_image 看素材的主体、留白和长宽比。先确定观看顺序，给标题、主体和辅助信息留出各自的空间。照片用 photo_place 置入授权目录内的相对路径，保留智能对象。文字保持可编辑，检查字体覆盖，避免将整张作品压成单层。
2. 分开命名背景、主体、标题和说明。用 photo_commands 按关键词查当前版本命令，例如 type、mask、transform；按返回的参数和前置条件执行 photo_edit，例如 {"id":"layer.new.layer","params":{}}。params 是对象，不是 JSON 字符串。蒙版前核对选区，之后核对编辑目标是蒙版还是图层。移动照片与底板前检查组关系，避免重复位移。
3. 每次重要改稿后 photo_preview，对照用户意见逐项检查边界、遮挡、字形、裁切和对比度。操作结果不明先检查，不重放。发生磁盘冲突时保留内存稿，用 photo_save_as 另取新文件名，说明两份文件的区别。
4. photo_export 指定新的 PNG 文件名。交付可编辑稿和成品的实际路径。做视频时将导出图复制到目标工程 public，不要移动原稿。

## 人工介入

仅查看已保存版本用 photo_view；用户亲自修改用 photo_handoff，等用户保存交还后重新打开。明确要求操作已打开窗口时，先 photo_desktop_status 核对名称和序号再 photo_desktop。桌面预览是窗口，修改由用户保存；当前文档发生变化就停下核实。photo_close 断开连接，不关闭用户窗口。
