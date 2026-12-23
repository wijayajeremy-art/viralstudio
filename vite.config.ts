import { defineConfig } from 'vite';

// The app itself is index.html (React + in-browser Babel). Vite serves it and
// forwards every /api/* request to the local Express + FFmpeg server.
const API_PORT = Number(process.env.API_PORT || 8787);

export default defineConfig({
  server: {
    port: 5173,
    proxy: {
      '/api': { target: `http://127.0.0.1:${API_PORT}`, changeOrigin: true },
    },
  },
});
