/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import DOMPurify from "dompurify";
import { expectNotNull } from "@itwin/core-bentley";

let purifier: typeof DOMPurify | undefined;

const forbiddenTooltipTags = [
  "style",
  "img",
  "picture",
  "source",
  "video",
  "audio",
  "track",
  "map",
  "area",
  "form",
  "input",
  "button",
  "select",
  "textarea",
  "option",
  "optgroup",
  "fieldset",
  "datalist",
  "output",
  "dialog",
];

const forbiddenTooltipAttrs = ["style", "background", "src", "srcset", "poster", "action", "formaction", "ping"];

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

/** Sanitizes formatted tooltip HTML, additionally excluding external media/resource elements, resource-loading attributes, and form controls.
 * @internal
 */
export function sanitizeTooltipHtml(html: string): DocumentFragment {
  return getPurifier().sanitize(html, {
    /* eslint-disable @typescript-eslint/naming-convention -- DOMPurify defines these option names. */
    USE_PROFILES: { html: true },
    FORBID_TAGS: forbiddenTooltipTags,
    FORBID_ATTR: forbiddenTooltipAttrs,
    RETURN_DOM_FRAGMENT: true,
    /* eslint-enable @typescript-eslint/naming-convention */
  }) ?? document.createDocumentFragment();
}
