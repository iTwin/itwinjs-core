/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import DOMPurify from "dompurify";
import { expectNotNull } from "@itwin/core-bentley";

let purifier: typeof DOMPurify | undefined;

/** Sanitizes formatted HTML, excluding inline CSS and non-HTML markup.
 * @internal
 */
export function sanitizeHtml(html: string): DocumentFragment {
  // The DOM may be installed after this module loads, as in Node-based tests.
  purifier ??= DOMPurify(expectNotNull(document.defaultView));
  return purifier.sanitize(html, {
    /* eslint-disable @typescript-eslint/naming-convention -- DOMPurify defines these option names. */
    USE_PROFILES: { html: true },
    FORBID_TAGS: ["style"],
    FORBID_ATTR: ["style"],
    RETURN_DOM_FRAGMENT: true,
    /* eslint-enable @typescript-eslint/naming-convention */
  }) ?? document.createDocumentFragment();
}
