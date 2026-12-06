import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'

// The web UI is a static single-page app. `npm run build` writes it to
// dist/web, which the local service serves; `npm run dev` mounts this config
// as middleware inside the same service, so the UI and the API always share
// one origin.
export default defineConfig({
  root: fileURLToPath(new URL('./web', import.meta.url)),
  esbuild: { jsx: 'automatic' },
  build: {
    outDir: fileURLToPath(new URL('./dist/web', import.meta.url)),
    emptyOutDir: true,
  },
})
