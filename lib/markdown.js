/**
 * Lightweight HTML escaping and safe Markdown rendering for chat messages.
 *
 * Security invariants:
 *  - All raw input is HTML-escaped before any formatting tags are introduced.
 *  - Code blocks and inline code are protected with placeholders so markdown
 *    constructs inside code cannot break out or alter markup.
 *  - Only http:// and https:// links are rendered, with quote/angle entities
 *    rejected from href values and `rel="noopener noreferrer"` always applied.
 */

export function escapeHtml(text) {
  return String(text ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function renderMarkdownLite(text) {
  const escaped = escapeHtml(text);

  // Pick a placeholder prefix guaranteed not to collide with user text.
  let sentinel = "\uE000BPAMD";
  while (escaped.includes(sentinel)) {
    sentinel += "_";
  }

  const placeholders = [];
  const stash = (html) => {
    const id = `${sentinel}${placeholders.length}\uE001`;
    placeholders.push([id, html]);
    return id;
  };

  // 1. Fenced code blocks (protected from further inline/link/bold parsing).
  let output = escaped.replace(/```[^\n]*\n([\s\S]*?)```/g, (_m, code) =>
    stash(`<pre><code>${code}</code></pre>`),
  );

  // 2. Inline code spans (protected from link/bold parsing).
  output = output.replace(/`([^`\n]+)`/g, (_m, code) => stash(`<code>${code}</code>`));

  // 3. Links: allow only http(s) URLs and reject escaped quotes/angles in href.
  output = output.replace(
    /\[([^\]]+)\]\((https?:\/\/(?:(?!&quot;|&#39;|&lt;|&gt;)[^\s)])+)\)/g,
    (_m, label, url) => stash(`<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`),
  );

  // 4. Bold emphasis.
  output = output.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");

  // Restore placeholders in reverse order using a function replacement so `$`
  // sequences in code or URLs are inserted verbatim.
  for (let i = placeholders.length - 1; i >= 0; i -= 1) {
    const [id, html] = placeholders[i];
    output = output.replace(id, () => html);
  }

  return output;
}
