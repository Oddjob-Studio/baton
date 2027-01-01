import MarkdownIt from "markdown-it";

/** Markup that is already safe. Everything else gets escaped on the way in. */
export class Html {
  readonly value: string;
  constructor(value: string) {
    this.value = value;
  }
}

const ESCAPES: Record<string, string> = {
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
};
export const escape = (s: string): string => s.replace(/[&<>"']/g, (c) => ESCAPES[c]!);

type Part = Html | string | number | null | undefined | false | Part[];

const render = (part: Part): string => {
  if (part === null || part === undefined || part === false) return "";
  if (part instanceof Html) return part.value;
  if (Array.isArray(part)) return part.map(render).join("");
  return escape(String(part));
};

/** Escapes every interpolated value unless it is itself `html`. */
export const html = (strings: TemplateStringsArray, ...parts: Part[]): Html =>
  new Html(strings.reduce((out, s, i) => out + render(parts[i - 1]) + s));

// Raw HTML stays off: most of this text is written by agents that have been
// reading other people's pages. markdown-it also refuses javascript: links.
const md = new MarkdownIt({ html: false, linkify: true, breaks: true });
// An image is a request to whatever host the text names, so show a link instead.
md.renderer.rules.image = (tokens, i) => {
  const src = String(tokens[i]!.attrGet("src") ?? "");
  return `<a href="${escape(src)}">${escape(tokens[i]!.content || "image")}</a>`;
};

export const markdown = (source: string): Html =>
  new Html(`<div class="md">${md.render(source)}</div>`);
