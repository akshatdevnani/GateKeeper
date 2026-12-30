import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// Override when the gateway runs elsewhere, e.g. GATEWAY_URL=http://127.0.0.1:8090 pnpm dev.
const gateway = process.env['GATEWAY_URL'] ?? 'http://127.0.0.1:8080';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: { '/api': gateway, '/readyz': gateway },
  },
});
