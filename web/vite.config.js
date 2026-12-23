import { defineConfig } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { createHash, randomUUID } from 'node:crypto';

const buildId = randomUUID();
const sha256 = source => createHash('sha256').update(source).digest('hex');

export default defineConfig({
  worker: {rollupOptions:{output:{inlineDynamicImports:true}}},
  define: { __SECRETARY_BUILD_ID__: JSON.stringify(buildId) },
  plugins: [svelte(), tailwindcss(), {
    name: 'secretary-build-version',
    apply: 'build',
    transformIndexHtml() {
      return [{tag:'meta', attrs:{name:'secretary-build', content:buildId}}];
    },
    generateBundle: {
      order: 'post',
      handler(_, bundle) {
        const assets = Object.values(bundle)
          .filter(file => file.fileName.startsWith('assets/'))
          .map(file => ({path:'/' + file.fileName, sha256:sha256(file.type === 'chunk' ? file.code : file.source)}));
        const manifest = {version:buildId, assets, htmlSha256:sha256(bundle['index.html'].source)};
        this.emitFile({type:'asset', fileName:'build-version.json', source:JSON.stringify(manifest)});
      },
    },
  }],
});
