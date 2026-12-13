import { useEffect, useRef } from 'react'

/**
 * 把一个界面值的后续变化写回 `ui.json`。
 *
 * 三件事一起做：跳过挂载那一帧（那个值本来就是刚从 bootstrap 读回来的，写回去只是
 * 白落一次盘）、按内容去重（对象/数组每次渲染都是新引用，直接比引用会每帧都写）、
 * 卸载后自然不再写。写失败一律忽略：偏好没存上只影响下次启动的默认值，不该弹错。
 */
export function usePrefsSync<T>(value: T, write: (value: T) => void): void {
  const last = useRef<string | null>(null)
  // write 只在值变化时执行，内联箭头函数的身份不影响结果。
  const writeRef = useRef(write)
  writeRef.current = write

  useEffect(() => {
    const snapshot = JSON.stringify(value) ?? ''
    if (last.current === null) {
      last.current = snapshot
      return
    }
    if (last.current === snapshot) return
    last.current = snapshot
    writeRef.current(value)
  }, [value])
}
