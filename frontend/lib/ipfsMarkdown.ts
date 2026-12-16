import { defaultUrlTransform } from "react-markdown";
import { defaultSchema } from "rehype-sanitize";
import type { Schema } from "hast-util-sanitize";

/**
 * URL and HTML rules for Markdown read from IPFS (bounty descriptions, submitted
 * work, dispute texts). Every one of these documents is written by a stranger.
 *
 * rehype-sanitize schema:
 *  - href / src only from http(s), ipfs, mailto; src also from data:, which
 *    ipfsUrlTransform has already narrowed to base64 raster images.
 *  - no <script>, no on*, no <iframe>, no <object>, etc.
 *  - <a> may carry target/rel (IPFSMarkdownClient always forces noopener noreferrer).
 */
export const IPFS_MARKDOWN_SCHEMA: Schema = {
  ...defaultSchema,
  protocols: {
    ...defaultSchema.protocols,
    href: ["http", "https", "ipfs", "mailto"],
    src:  ["http", "https", "ipfs", "data"],
  },
  attributes: {
    ...defaultSchema.attributes,
    a:   [...(defaultSchema.attributes?.a ?? []),   ["target"], ["rel"]],
    img: [...(defaultSchema.attributes?.img ?? []), ["loading"], ["alt"], ["title"]],
  },
};

// Through our own cached, multi-gateway-raced endpoint instead of pointing
// straight at one public gateway from the browser - see lib/ipfsServer.ts.
// A single hardcoded gateway (previously ipfs.io) means an image the poster
// can see (their own upload, likely already warm from posting) can still be
// a broken icon for the taker if that one gateway hasn't yet picked the
// content up from Pinata's DHT announcement.
export function rewriteIpfsUrl(raw: string | undefined): string {
  if (!raw) return "";
  if (raw.startsWith("ipfs://")) return `/api/ipfs/read/${raw.slice(7)}`;
  return raw;
}

// react-markdown's defaultUrlTransform lets only http(s), mailto and a few other
// schemes through, and it runs before rehype-sanitize and before the components: every
// ipfs:// link and image in a submission reached them as "", so attachments showed
// as broken images and dead links on every bounty page. ipfs:// is rewritten to the
// read-through endpoint here; anything else still takes the default transform.
//
// An image may also be embedded in the document itself as a base64 data: URL: the
// worker on BaseBounty #10 delivered the PNG that way, and the poster saw a broken
// icon instead of the work. Raster types only, and only as an image source: a data:
// link is a page the submitter controls, and SVG is a document, not a bitmap.
const EMBEDDED_IMAGE = /^data:image\/(?:png|jpeg|gif|webp);base64,/i;

export function ipfsUrlTransform(url: string, key: string): string {
  if (url.startsWith("ipfs://")) return rewriteIpfsUrl(url);
  if (key === "src" && EMBEDDED_IMAGE.test(url)) return url;
  return defaultUrlTransform(url);
}
