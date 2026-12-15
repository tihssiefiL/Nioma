// Vite 把头像导入转换为图片 URL，无需引入整套 vite/client 类型。
declare module '*.svg' {
  const src: string
  export default src
}
