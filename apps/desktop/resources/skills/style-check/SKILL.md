---
name: style-check
description: 读页面上真正生效的字号、间距、颜色、布局数值，和设计稿或用户给的预期值逐项比对，列出差在哪。当用户说「样式对不对」「和设计稿不一样 / 对不上」「量一下实际是多少」「这个间距是不是错了」「颜色怎么不对」「字号看着偏大/偏小」时使用。
category: 前端
tags: 样式,设计令牌,前端,像素
---

# 样式核对（style-check）

判断「样式对不对」唯一可靠的方式是读浏览器**算出来的**值，不是看截图，也不是读代码里写的值。多层样式覆盖、继承、不同屏幕宽度，都会让「代码里写的」和「实际显示的」不一致。

## 何时使用

- 用户给了预期值（设计稿数值、设计令牌、口头描述「应该是 14px」）。
- 用户说「这里样式不对」「间距怪怪的」「颜色偏了」「和设计稿不一样」。
- 不适用：没有任何预期值的「你觉得好看吗」——先问用户要基准，否则只能给现状快照。

## 为什么必须读计算样式

| 读源码 | 读计算样式 |
| --- | --- |
| 看到 `font-size: 14px` 声明 | 看到实际生效的 `16px`（可能被更高优先级覆盖） |
| 不知道是否被继承 | `getComputedStyle` 已解析继承 |
| 不知道 rem/em 换算结果 | 已是最终像素值（`em` 会给出 px） |
| 不知道媒体查询命中哪一支 | 当前视口下的最终值 |

`page_extract{mode:'style'}` 就是在页面上下文跑 `getComputedStyle(el)`，返回属性名 → 计算值的映射。

## 步骤

1. **确定基准**：从用户、设计令牌文件（如 `tokens.css`、`tailwind.config`、设计文档）或本轮任务描述里拿到预期值。没有基准就不要声称「不对」，只报「当前值」并请用户给预期。
2. **打开页面**：`page_open`，本地静态页用 `path`，dev server 用 `url`（`localhost:端口` 按 http）。
3. **等渲染**：`page_wait` 等关键 selector，避免读到未应用样式的首帧。
4. **逐项读值**：`page_extract{selector, mode:'style', properties:[...]}`。只传你要核对的属性，减少噪音：
   - 排版：`font-size`、`font-weight`、`line-height`、`font-family`
   - 间距：`padding`、`margin`、`gap`
   - 颜色：`color`、`background-color`、`border-color`
   - 布局：`display`、`flex-direction`、`justify-content`、`align-items`
   - 外观：`border-radius`、`box-shadow`、`opacity`
5. **需要位置时**用 `mode:'box'` 读 `getBoundingClientRect`（视口坐标；页面滚动后会变，结论里注明）。
6. **对照**：算偏差，区分「精确不符」（14 vs 16）和「近似不符」（8.5 vs 8，多半是缩放或 rem 换算）。
7. **定位原因**（可选）：读项目里对应的 CSS/组件文件，找覆盖来源。查不到就只报现象。

## 判定规则

- 任何数值差异都写出**当前值 + 预期值 + 来源**（哪个选择器读出来的）。
- 单位一律用计算后的 px；`line-height: normal` 这类非数值如实写出，不强行换算。
- 颜色比较注意格式差异（`rgb(0,0,0)` vs `#000` vs `rgba(0,0,0,1)`），先归一化再判定。
- 响应式场景：记录你在哪个视口宽度下量的（`page_open{viewport}` 指定），不同宽度结论不可混用。
- 截图只作辅助：用来说明「肉眼也能看出偏」，不能替代数值。

## 输出模板

```markdown
## 样式核对：<页面> · 视口 1280×900

| 元素 | 属性 | 当前值 | 预期值 | 判定 | 来源 |
| --- | --- | --- | --- | --- | --- |
| `.card` | font-size | 16px | 14px | ❌ 偏大 | extract style |
| `.card` | padding | 12px | 12px | ✅ | extract style |
| `.btn-primary` | background-color | rgb(59,130,246) | #3b82f6 | ✅（等价） | extract style |
| `.nav` | display | flex | flex | ✅ | extract style |

偏差 2 项：font-size 偏大 2px（`.card`），gap 缺失（`.list` 读到 normal，预期 8px）。
```

## 边界

- 不判断设计是否合理，只判断「实现是否符合给定基准」。
- 不做像素级截图比对（跨平台渲染不稳定）；需要视觉回归就写成 e2e 测试。
- 不修改样式文件；给出「哪个选择器需要改」就够了。
