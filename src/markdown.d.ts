// Markdown imports are strings: `vite-markdown.ts` does it for Vite and vitest,
// the `Text` rule in wrangler.jsonc for the esbuild bundle `wrangler deploy` makes.

declare module '*.md' {
  const content: string;
  export default content;
}

// The card page `scripts/build-card.mjs` writes, imported as text the same way. See docs/mcp.md.
declare module '*.html' {
  const content: string;
  export default content;
}
