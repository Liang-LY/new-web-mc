import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Dev server proxies API + WebSocket to the backend, so the browser only ever uses relative URLs.
const backend = process.env.MC_BACKEND ?? 'http://127.0.0.1:25555';
export default defineConfig({
  root: 'src/web',
  plugins: [react()],
  build: {
    outDir: '../../dist', emptyOutDir: true, chunkSizeWarningLimit: 700,
    // libraries in their own files: they change rarely, so the browser keeps them cached across app updates
    rollupOptions: {
      output: {
        manualChunks(id: string) {
          if (id.includes('node_modules/three/')) return 'three';
          if (/node_modules\/(react|react-dom|scheduler|zustand)\//.test(id)) return 'react';
          if (id.includes('node_modules/zod/')) return 'zod';
          return undefined;
        },
      },
    },
  },
  server: {
    host: process.env.VITE_HOST ?? '127.0.0.1',
    port: Number(process.env.VITE_PORT ?? 5173),
    // only accept arbitrary Host names when deliberately exposed (VITE_HOST set); default: localhost/IPs only
    allowedHosts: process.env.VITE_HOST ? true : undefined,
    proxy: { '/api': backend, '/ws': { target: backend.replace('http', 'ws'), ws: true } },
  },
  worker: { format: 'es' },
});
