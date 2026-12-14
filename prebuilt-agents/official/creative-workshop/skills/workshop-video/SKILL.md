---
name: workshop-video
description: 用 Remotion 编排视频、动画、字幕与声音，维护可移植工程，抽帧检查、提交独立渲染并核对成片。
---

## 工程

新作用 remotion_create({"project":"intro"})，project 是创作目录下一级目录名。续作先读 package.json、src/index.ts、src/Root.tsx 和 public。保留注册入口、Video 和 composition 的导出约定。素材放 public，通过 staticFile('poster.png') 引用，不写本机绝对路径。新建后用 remotion_install 装依赖，它用的是工坊自带的 Node 和 npm，不需要用户确认，也不要改用命令行安装；扩展依赖写进作品清单，不改宿主，不混装不同版本的 Remotion 包。安装返回 ID，用 remotion_status 确认对应任务完成。

## 编排

- 根据用途确定宽高、帧率与总时长。先把旁白和场景拆成帧段；30 fps 下 [0,90) 是前三秒。Sequence 内 useCurrentFrame() 从零开始，跨场景共享运动时从父组件传入全局帧。过渡重叠从总时长扣除。
- 让每帧可独立重现。用 interpolate(frame,[0,15],[0,1],{extrapolateLeft:'clamp',extrapolateRight:'clamp'}) 控制淡入，用 spring 按实际 fps 驱动位移。不要依赖计时器、CSS 动画或无种子随机数。三维旋转直接由帧号求角度，不累加上一次渲染的角度。
- 文字避开裁切区，按实际字形检查换行。图片使用 Img，等字体和异步素材就绪再呈现。音频与对应场景共用帧边界，核对开头、转场和尾音，不仅看画面。

## 检查和交付

每轮完成改稿后用 remotion_preview({"project":"intro"}) 将当前工程交给右栏。预览读取 src/Root.tsx 的静态 composition 导出（含 defaultProps），不支持 calculateMetadata；提交预览不等于检查成功，仍需实际抽帧。

remotion_still 指定 project 和 frame，检查场景中段、转场前后及末帧（总帧数减一）。等对应 ID completed 后 read_image 读取 output；全黑的首帧不代表整片失败。remotion_render 提交后告知任务 ID；submitted、stopping 都不是完成。用 remotion_status 核实输出，取消只对目标 ID 调 remotion_cancel。失败时先定位依赖、浏览器或源码问题，不重复提交。渲染浏览器由工坊所有作品共用一份。提交时提示还没装，就调 workshop_prepare（engine 填 browser）装上再重新提交，不要往作品目录里另下一份。装不上时，用一个现成的 Chrome，以 workshop_configure 填「Remotion 渲染浏览器」的路径；或请用户在工坊首页点「下载」。交付 MP4 和含 src、public、package.json、package-lock.json、README.md 的工程，说明 npm ci、npm run studio、npm run render。没有检查音轨或实际播放时如实说明。
