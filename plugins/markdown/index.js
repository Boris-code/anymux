// Markdown experience plugin: offline vendor assets, editorial styling,
// reading enhancements, ADE review/quote integration, and headless WYSIWYG editing.

export const name = 'markdown';
export const inject = ['ui'];

export function apply(ctx) {
  ctx.ui.contribute(new URL('./client/page.json', import.meta.url));
}
