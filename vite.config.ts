import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import fs from 'fs';
import path from 'path';
import {defineConfig, loadEnv} from 'vite';

export default defineConfig(({ mode }) => {
  const browserHostKit = loadEnv(mode, process.cwd(), 'VITE_').VITE_MONOLITH_STUDIO_BROWSER_HOST === '1';
  let resolvedDist: string | undefined;
  return {
    plugins: [
      react(),
      tailwindcss(),
      // Copies src/assets into dist/ so root-relative URLs like
      // "/src/assets/images/..." (e.g. generate_image output) still resolve
      // in production builds. Do not remove.
      {
        name: 'copy-unbundled-src-assets',
        apply: 'build',
        configResolved(config) {
          resolvedDist = path.resolve(config.root, config.build.outDir);
        },
        closeBundle(error?: Error): void {
          if (error || !resolvedDist) {
            return;
          }
          const distDir = resolvedDist;
          const srcAssets = path.resolve(__dirname, 'src/assets');
          if (browserHostKit) {
            const landingPath = path.join(distDir, 'studio-join.html');
            const landing = fs.readFileSync(landingPath, 'utf8');
            if (!landing.includes('</head>')) throw new Error('Could not enable the browser Studio invite landing.');
            fs.writeFileSync(landingPath, landing.replace('</head>',
              '  <meta name="monolith-browser-host" content="enabled">\n</head>'));
            fs.writeFileSync(path.join(distDir, 'studio-browser-pilot.txt'), 'MONOLITH Studio browser pilot\n');
          }
          const distAssets = path.resolve(distDir, 'src/assets');
          if (fs.existsSync(distDir) && fs.existsSync(srcAssets)) {
            fs.cpSync(srcAssets, distAssets, {recursive: true, force: true});
          }
        },
      },
    ],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});
