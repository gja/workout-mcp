// Markdown imports are strings: `vite-markdown.ts` does it for Vite and vitest,
// the `Text` rule in wrangler.jsonc for the esbuild bundle `wrangler deploy` makes.

declare module '*.md' {
  const content: string;
  export default content;
}

// An MCP Apps view with its script bundled in by `vite-markdown.ts`; the query keeps it from the Cloudflare plugin's raw-HTML rule.
declare module '*.view.html?view' {
  const content: string;
  export default content;
}
