import { buildSync } from 'esbuild';
import type { Plugin } from 'vite';

/** A `.view.html` with its one `<script src>` bundled in, since an MCP Apps host fetches nothing else. */
function inlineView(html: string, id: string, watch: (file: string) => void): string {
  return html.replace(/<script type="module" src="([^"]+)"><\/script>/, (_, src: string) => {
    const dir = id.slice(0, id.lastIndexOf('/'));
    const { outputFiles, metafile } = buildSync({
      entryPoints: [src], absWorkingDir: dir, bundle: true, write: false, metafile: true,
      format: 'iife', target: 'es2022', minify: true, charset: 'utf8',
    });
    for (const input of Object.keys(metafile.inputs)) watch(new URL(input, `file://${dir}/`).pathname);
    // `</script` inside the bundle would end the tag early.
    const code = outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
    return `<script>${code}</script>`;
  });
}

/**
 * Markdown as a string, so a document that is prose stays a `.md` file rather
 * than being escaped into a template literal; likewise a `.view.html`, the page an
 * MCP Apps host draws. `enforce: 'pre'` and `transform`:
 * the file arrives here as its own text, and has to leave as JavaScript before
 * anything downstream tries to parse it as such.
 */
export const markdown = (): Plugin => ({
  name: 'markdown-as-string',
  enforce: 'pre',
  transform(code, id) {
    if (id.endsWith('.view.html?view')) {
      const html = inlineView(code, id.slice(0, -'?view'.length), (file) => this.addWatchFile(file));
      return { code: `export default ${JSON.stringify(html)};`, map: null };
    }
    if (!id.endsWith('.md')) return null;
    return { code: `export default ${JSON.stringify(code)};`, map: null };
  },
});
