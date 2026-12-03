import { resolve } from 'node:path'
import react from '@vitejs/plugin-react'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'

const protocol = resolve('../../packages/protocol/src')

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin({ exclude: ['@nioma/protocol'] })],
    resolve: {
      alias: { '@nioma/protocol': protocol },
    },
  },
  preload: {
    plugins: [externalizeDepsPlugin({ exclude: ['@nioma/protocol'] })],
    resolve: {
      alias: { '@nioma/protocol': protocol },
    },
  },
  renderer: {
    plugins: [react()],
    resolve: {
      alias: { '@nioma/protocol': protocol },
    },
  },
})
