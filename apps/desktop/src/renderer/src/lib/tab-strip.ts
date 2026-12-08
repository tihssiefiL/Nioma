/**
 * 把标签条里的某个标签滚到滚动容器的水平中间。
 *
 * 侧栏顶栏是一个横向滚动容器：固定 Tab 与预览标签共用同一条，标签多或面板窄时
 * 整行会滚。只做「滚进视野」的话，切换后标签会贴在左/右边缘，看不清当前选的是哪一个，
 * 也看不到两侧还有哪些标签；居中滚动能把选中项放到视野中央，两侧留出上下文。
 *
 * 目标位置按容器的可滚动范围夹紧：最前/最后的标签自然贴边，不会被推出一片空白。
 */
export function centerTabInStrip(
  strip: HTMLElement | null | undefined,
  tab: HTMLElement | null | undefined,
): void {
  if (!strip || !tab) return
  // 内容装得下就不需要滚动，也不该动 scrollLeft。
  const maxScroll = strip.scrollWidth - strip.clientWidth
  if (maxScroll <= 0) return

  const stripRect = strip.getBoundingClientRect()
  const tabRect = tab.getBoundingClientRect()
  // rect 是视口坐标，与当前 scrollLeft 无关：标签中心与容器中心的差值
  // 就是还需要补的滚动量，加上当前 scrollLeft 才是目标位置。
  const delta = tabRect.left + tabRect.width / 2 - (stripRect.left + stripRect.width / 2)
  const target = Math.min(Math.max(strip.scrollLeft + delta, 0), maxScroll)

  // 已经居中（或由于夹紧而无处可动）就不要发起一次空滚动。
  if (Math.abs(target - strip.scrollLeft) < 1) return
  strip.scrollTo({ left: target, behavior: 'smooth' })
}
