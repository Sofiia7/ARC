"use client";

import { useEffect, useState } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeSanitize from "rehype-sanitize";
import { fetchIpfsText } from "@/lib/ipfs";
import { IPFS_MARKDOWN_SCHEMA, ipfsUrlTransform, rewriteIpfsUrl } from "@/lib/ipfsMarkdown";

type Props = { cid: string };

function textOf(node: React.ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  return "";
}

// A download from the read endpoint is named after the CID, with no extension, so
// a submitted .zip would not open with a double click. When the link text is a
// file name, it rides along for the Content-Disposition header.
const FILE_NAME = /^[\w .-]{1,96}\.[A-Za-z0-9]{1,8}$/;
function withFileName(href: string, label: string): string {
  if (!href.startsWith("/api/ipfs/read/") || !FILE_NAME.test(label)) return href;
  return `${href}?filename=${encodeURIComponent(label)}`;
}

const COMPONENTS: Components = {
  a: ({ node: _node, href, children, ...props }) => (
    <a
      {...props}
      href={withFileName(rewriteIpfsUrl(href), textOf(children).trim())}
      target="_blank"
      rel="noopener noreferrer nofollow"
      className="text-blue-300 hover:text-blue-200 underline"
    >
      {children}
    </a>
  ),
  img: ({ node: _node, src, alt, ...props }) => (
    <img
      {...props}
      src={rewriteIpfsUrl(typeof src === "string" ? src : "")}
      alt={alt ?? ""}
      loading="lazy"
      className="my-3 rounded-lg max-w-full border border-white/10"
    />
  ),
  code: ({ children, ...props }) => (
    <code {...props} className="bg-white/10 px-1.5 py-0.5 rounded text-sm font-mono">
      {children}
    </code>
  ),
  // A code block keeps its lines and scrolls inside the card instead of
  // widening the page (the wrapper's overflow-wrap cannot break `white-space: pre`).
  pre: ({ node: _node, ...props }) => (
    <pre {...props} className="my-3 max-w-full overflow-x-auto" />
  ),
};

// NadBounty stores its descriptions as JSON ({ version, title, description, ... });
// Arc and Base store plain Markdown. Show the human text either way.
function descriptionOf(text: string): string {
  const t = text.trim();
  if (!t.startsWith("{")) return text;
  try {
    const j = JSON.parse(t) as { description?: unknown };
    if (j && typeof j === "object" && typeof j.description === "string") return j.description;
  } catch { /* not JSON: plain Markdown */ }
  return text;
}

export function IPFSMarkdownClient({ cid }: Props) {
  const [content, setContent] = useState<string | null>(null);
  const [error, setError]     = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setError(false);
    fetchIpfsText(cid)
      .then(text => { if (!cancelled) setContent(descriptionOf(text)); })
      .catch(()   => { if (!cancelled) setError(true); });
    return () => { cancelled = true; };
  }, [cid, attempt]);

  if (error) {
    return (
      <p className="text-gray-400 text-sm italic">
        Failed to load from IPFS (public gateways are occasionally slow/unreachable). CID: {cid}
        {" "}
        <button
          type="button"
          onClick={() => { setContent(null); setAttempt(a => a + 1); }}
          className="text-blue-300 hover:text-blue-200 underline not-italic"
        >
          Retry
        </button>
      </p>
    );
  }
  if (content === null)
    return <div className="h-16 bg-white/5 border border-white/10 rounded animate-pulse" />;

  return (
    // overflow-wrap:anywhere lets an unbroken token (a URL, a hash, an address)
    // wrap inside the card. Without it one long link made the whole bounty page
    // 480 px wide on a 390 px phone (bounty #15's bug report, 2026-09-27).
    <div className="prose prose-invert prose-sm max-w-none text-gray-100 leading-relaxed [overflow-wrap:anywhere]">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={[[rehypeSanitize, IPFS_MARKDOWN_SCHEMA]]}
        urlTransform={ipfsUrlTransform}
        components={COMPONENTS}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
}
