import { build } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const outDir = path.resolve(rootDir, 'dist');

const sharedResolve = {
  alias: {
    '@': path.resolve(rootDir, 'src'),
  },
};

async function runBuild() {
  // 1. HTML extension pages (popup.html, study.html) + public/ static copy
  await build({
    root: rootDir,
    publicDir: path.resolve(rootDir, 'public'),
    plugins: [react()],
    resolve: sharedResolve,
    build: {
      outDir,
      emptyOutDir: true,
      sourcemap: false,
      rollupOptions: {
        input: {
          popup: path.resolve(rootDir, 'popup.html'),
          study: path.resolve(rootDir, 'study.html'),
        },
      },
    },
  });

  // 2. Background Service Worker (single ESM file)
  await build({
    root: rootDir,
    publicDir: false,
    resolve: sharedResolve,
    define: {
      'process.env.NODE_ENV': JSON.stringify('production'),
    },
    build: {
      outDir,
      emptyOutDir: false,
      sourcemap: false,
      lib: {
        entry: path.resolve(rootDir, 'src/background/index.ts'),
        formats: ['es'],
        fileName: () => 'background.js',
      },
      rollupOptions: {
        output: {
          inlineDynamicImports: true,
        },
      },
    },
  });

  // 3. Content Script (single self-contained IIFE file)
  await build({
    root: rootDir,
    publicDir: false,
    plugins: [react()],
    resolve: sharedResolve,
    define: {
      'process.env.NODE_ENV': JSON.stringify('production'),
    },
    build: {
      outDir,
      emptyOutDir: false,
      sourcemap: false,
      cssCodeSplit: false,
      lib: {
        entry: path.resolve(rootDir, 'src/content/index.ts'),
        name: 'LuminaReadContent',
        formats: ['iife'],
        fileName: () => 'content.js',
      },
      rollupOptions: {
        output: {
          inlineDynamicImports: true,
        },
      },
    },
  });

  console.log('LuminaRead MV3 build complete -> dist/');
}

runBuild().catch((err) => {
  console.error(err);
  process.exit(1);
});
