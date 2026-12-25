import type { ComponentProps } from 'react'

export interface ButtonProps extends ComponentProps<'button'> {
  variant?: 'primary' | 'danger' | 'ghost' | 'accent' | 'warn'
}

/** 默认不提交所在表单。沿用组件库的键盘焦点、禁用态和主题样式。 */
export function Button({ variant, className, type = 'button', ...props }: ButtonProps): React.JSX.Element {
  const classes = ['ui-button', variant && `ui-button-${variant}`, className].filter(Boolean).join(' ')
  return <button {...props} type={type} className={classes} />
}
