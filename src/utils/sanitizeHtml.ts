/**
 * Minimal server-side HTML sanitizer for rich-text fields written by the Quill editor
 * (reasons, notes, descriptions). Keeps a small safe tag subset, drops every attribute except a
 * safe `href` on links, and removes script/style/iframe blocks entirely. Always sanitize on WRITE.
 */
const ALLOWED = new Set(["p", "br", "strong", "b", "em", "i", "u", "s", "ul", "ol", "li", "h1", "h2", "h3", "blockquote", "a"]);

export const sanitizeHtml = (html: string | null | undefined): string => {
  if (!html) return "";
  return html
    .replace(/<(script|style|iframe|object|embed)[\s\S]*?<\/\1>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<\/?([a-z][a-z0-9]*)\b([^>]*)>/gi, (full, tag: string, attrs: string) => {
      const name = tag.toLowerCase();
      if (!ALLOWED.has(name)) return "";
      if (full.startsWith("</")) return `</${name}>`;
      if (name === "a") {
        const m = attrs.match(/href\s*=\s*("([^"]*)"|'([^']*)')/i);
        const href = (m?.[2] ?? m?.[3] ?? "").trim();
        if (/^(https?:|mailto:|\/)/i.test(href)) return `<a href="${href.replace(/"/g, "&quot;")}" target="_blank" rel="noopener noreferrer">`;
        return "<a>";
      }
      return `<${name}>`;
    });
};

/** Plain-text version (for search, list previews and e-mail subjects). */
export const stripHtml = (html: string | null | undefined): string =>
  (html ?? "")
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
    .replace(/<\/(p|li|h[1-6]|blockquote)>/gi, " ")
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
