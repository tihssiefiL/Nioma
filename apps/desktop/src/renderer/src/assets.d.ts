// Vite 把图片导入换成运行时 URL。渲染层只用到一个头像图，所以这里只声明 png，
// 不引入 vite/client 的整套类型（tsconfig 的 types 只有 node）。
declare module '*.png' {
  const src: string
  export default src
}
