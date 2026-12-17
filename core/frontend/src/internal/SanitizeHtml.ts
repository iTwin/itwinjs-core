/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import DOMPurify from "dompurify";
import { expectNotNull } from "@itwin/core-bentley";

let purifier: typeof DOMPurify | undefined;

const allowedTooltipTags = [
  "abbr",
  "b",
  "bdi",
  "bdo",
  "blockquote",
  "br",
  "caption",
  "cite",
  "code",
  "col",
  "colgroup",
  "dd",
  "del",
  "dfn",
  "div",
  "dl",
  "dt",
  "em",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "hr",
  "i",
  "ins",
  "kbd",
  "li",
  "mark",
  "ol",
  "p",
  "pre",
  "q",
  "s",
  "samp",
  "small",
  "span",
  "strong",
  "sub",
  "sup",
  "table",
  "tbody",
  "td",
  "tfoot",
  "th",
  "thead",
  "time",
  "tr",
  "u",
  "ul",
  "var",
  "wbr",
];

const allowedTooltipAttrs = [
  "abbr",
  "align",
  "colspan",
  "datetime",
  "dir",
  "headers",
  "lang",
  "rowspan",
  "scope",
  "span",
  "valign",
];

function getPurifier(): typeof DOMPurify {
  // The DOM may be installed after this module loads, as in Node-based tests.
  return purifier ??= DOMPurify(expectNotNull(document.defaultView));
}

/** Sanitizes formatted HTML, excluding inline CSS and non-HTML markup.
 * @internal
 */
export function sanitizeHtml(html: string): DocumentFragment {
  return getPurifier().sanitize(html, {
    /* eslint-disable @typescript-eslint/naming-convention -- DOMPurify defines these option names. */
    USE_PROFILES: { html: true },
    FORBID_TAGS: ["style"],
    FORBID_ATTR: ["style"],
    RETURN_DOM_FRAGMENT: true,
    /* eslint-enable @typescript-eslint/naming-convention */
  }) ?? document.createDocumentFragment();
}

/** Sanitizes tooltip HTML using a static-formatting tag and attribute allowlist (excluding scripts, inline styles,
 * external media/resources, links, disclosure widgets, focus attributes, and form controls).
 * @internal
 */
export function sanitizeTooltipHtml(html: string): DocumentFragment {
  return getPurifier().sanitize(html, {
    /* eslint-disable @typescript-eslint/naming-convention -- DOMPurify defines these option names. */
    ALLOWED_TAGS: allowedTooltipTags,
    ALLOWED_ATTR: allowedTooltipAttrs,
    ALLOW_ARIA_ATTR: false,
    ALLOW_DATA_ATTR: false,
    RETURN_DOM_FRAGMENT: true,
    /* eslint-enable @typescript-eslint/naming-convention */
  }) ?? document.createDocumentFragment();
}
