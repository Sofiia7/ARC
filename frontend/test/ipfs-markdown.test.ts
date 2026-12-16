import test from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import rehypeSanitize from "rehype-sanitize";
import { IPFS_MARKDOWN_SCHEMA, ipfsUrlTransform } from "../lib/ipfsMarkdown";

// The same pipeline IPFSMarkdownClient renders with, without its styling.
function render(markdown: string): string {
  return renderToStaticMarkup(
    createElement(ReactMarkdown, {
      rehypePlugins: [[rehypeSanitize, IPFS_MARKDOWN_SCHEMA]],
      urlTransform: ipfsUrlTransform,
      children: markdown,
    }),
  );
}

const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

test("a raster image embedded in the submission is shown (BaseBounty #10)", () => {
  assert.ok(render(`![work](${PNG})`).includes(`src="${PNG}"`));
  for (const type of ["jpeg", "gif", "webp"]) {
    const url = `data:image/${type};base64,AAAA`;
    assert.ok(render(`![work](${url})`).includes(`src="${url}"`), type);
  }
});

test("a data: URL is never a link target", () => {
  const html = render(`[open](${PNG}) [page](data:text/html;base64,PHNjcmlwdD4=)`);
  assert.ok(!html.includes("data:"), html);
});

test("other data: URLs stay out of images", () => {
  for (const url of [
    "data:image/svg+xml;base64,PHN2Zz4=",
    "data:text/html;base64,PHNjcmlwdD4=",
    "data:image/png,raw",
    "data:image/pngx;base64,AAAA",
  ]) {
    const html = render(`![x](${url})`);
    assert.ok(!html.includes("data:"), html);
  }
});

test("script URLs stay blocked", () => {
  const html = render("[a](javascript:alert(1)) ![b](javascript:alert(1))");
  assert.ok(!html.includes("javascript:"), html);
});

test("ipfs and https URLs keep working", () => {
  const html = render("![a](ipfs://bafyimg) [b](ipfs://bafydoc) ![c](https://example.com/c.png)");
  assert.ok(html.includes('src="/api/ipfs/read/bafyimg"'), html);
  assert.ok(html.includes('href="/api/ipfs/read/bafydoc"'), html);
  assert.ok(html.includes('src="https://example.com/c.png"'), html);
});
