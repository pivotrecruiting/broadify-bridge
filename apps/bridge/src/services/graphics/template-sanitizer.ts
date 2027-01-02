const SCRIPT_PATTERN = /<script\b/i;
const EVENT_HANDLER_PATTERN = /\bon\w+\s*=/i;
const IFRAME_PATTERN = /<iframe\b/i;
const OBJECT_PATTERN = /<object\b/i;
const EMBED_PATTERN = /<embed\b/i;
const LINK_PATTERN = /<link\b/i;
const JAVASCRIPT_URL_PATTERN = /javascript:/i;
const EXTERNAL_URL_PATTERN = /(https?:\/\/|wss?:\/\/|data:|file:|ftp:|blob:)/i;
// Protocol-relative URLs (//host/path) carry no scheme, so the scheme scan
// above never sees them. They are only matched in URL-bearing positions -
// attribute values and CSS url() - so prose like "a // b" is not hit.
const PROTOCOL_RELATIVE_ATTRIBUTE_PATTERN =
  /\b(?:src|href|poster|srcset|action|formaction|xlink:href)\s*=\s*["']?\s*\/\//i;
const PROTOCOL_RELATIVE_CSS_URL_PATTERN = /url\(\s*["']?\s*\/\//i;
// <base> rewrites every relative reference; meta refresh navigates the
// renderer away from the template. Neither has a legitimate template use.
const BASE_TAG_PATTERN = /<base\b/i;
const META_REFRESH_PATTERN = /<meta\b[^>]*http-equiv\s*=\s*["']?\s*refresh/i;
// Inline SVG carries W3C namespace IDENTIFIERS (xmlns="http://www.w3.org/...")
// that are never fetched - templates with vector logos were rejected as
// "external URL" over them. Only the xmlns attribute form and only w3.org.
const W3_NAMESPACE_ATTRIBUTE_PATTERN =
  /\s(?:xmlns(?::[a-z0-9-]+)?|xml:\w+)\s*=\s*"http:\/\/www\.w3\.org\/[^"]*"/gi;
// Embedded raster images are how self-contained (AI-generated) templates ship
// logos. Only base64 raster formats - data:text/html and data:image/svg+xml
// (which may carry script) stay blocked.
const SAFE_DATA_IMAGE_PATTERN =
  /data:image\/(?:png|jpe?g|gif|webp|avif);base64,[a-z0-9+/=]*/gi;
// Above this much embedded image data the template still works, but every
// graphics_send hauls it through the relay - warn like the filter warnings do.
const EMBEDDED_IMAGE_WARN_BYTES = 262_144;
const IMPORT_PATTERN = /@import/i;
const STYLE_BREAKOUT_PATTERN = /<\/style>/i;
const ASSET_URL_PATTERN = /asset:\/\/([a-zA-Z0-9_-]+)/g;
const BACKDROP_FILTER_PATTERN = /backdrop-filter\s*:/i;
const FILTER_PATTERN = /(^|[;{]\s*)filter\s*:/i;
const BLUR_PATTERN = /blur\(\s*([0-9.]+)px\s*\)/gi;
const BOX_SHADOW_DECLARATION_PATTERN = /box-shadow\s*:[^;]+/gi;
const PX_VALUE_PATTERN = /([0-9.]+)px/gi;
const ANIMATED_FILTER_PATTERN = /@(keyframes|-\w+-keyframes)[\s\S]*filter\s*:/i;
const LARGE_BLUR_PX = 24;
const LARGE_BOX_SHADOW_PX = 80;

/** Named character references for the characters of URLs and at-rules. */
const NAMED_REFERENCES: Record<string, string> = {
  amp: "&",
  apos: "'",
  bsol: "\\",
  colon: ":",
  commat: "@",
  lpar: "(",
  newline: "\n",
  period: ".",
  quot: '"',
  rpar: ")",
  semi: ";",
  sol: "/",
  tab: "\t",
};
const HTML_REFERENCE_PATTERN =
  /&(?:#x([0-9a-f]+)|#([0-9]+)|(amp|apos|bsol|colon|commat|lpar|newline|period|quot|rpar|semi|sol|tab));?/gi;
const CSS_ESCAPE_PATTERN = /\\(?:([0-9a-f]{1,6})[ \t\n\r\f]?|\r?\n|([^\n\r\f0-9a-f]))/gi;
// A scheme is enough for the browser ("http:host" loads from host), and it
// reads "\\" like "/". Only in URL-bearing positions, so prose is not hit.
const LOOSE_URL_PATTERN =
  /(?:\b(?:src|href|poster|srcset|action|formaction|xlink:href)\s*=|url\()\s*["']?\s*(?:(?:https?|wss?|ftp|file|blob):|[\\/]{2})/i;

const fromCodePoint = (hex: string | undefined, decimal?: string): string => {
  const code = hex ? Number.parseInt(hex, 16) : Number(decimal);
  return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
};

/**
 * The forms in which the browser reads a template: character references
 * resolved, CSS escapes resolved, and without the line breaks and tabs it
 * drops from URLs. The checks run on these in addition to the original.
 */
function getDecodedForms(text: string): string[] {
  const withoutReferences = text.replace(
    HTML_REFERENCE_PATTERN,
    (_match, hex?: string, decimal?: string, name?: string) =>
      name
        ? (NAMED_REFERENCES[name.toLowerCase()] ?? "")
        : fromCodePoint(hex, decimal)
  );
  const withoutEscapes = withoutReferences.replace(
    CSS_ESCAPE_PATTERN,
    (_match, hex?: string, char?: string) =>
      hex ? fromCodePoint(hex) : (char ?? "")
  );
  return [withoutReferences, withoutEscapes].map((form) =>
    form.replace(/[\t\n\r]/g, "")
  );
}

/**
 * Apply the URL and import rules to the decoded forms of a template.
 *
 * @param html Raw HTML template string.
 * @param css Raw CSS template string.
 */
function assertDecodedFormsAllowed(html: string, css: string): void {
  for (const form of [...getDecodedForms(html), ...getDecodedForms(css)]) {
    if (JAVASCRIPT_URL_PATTERN.test(form)) {
      throw new Error("Template contains javascript: URLs");
    }
    const scannable = form
      .replace(W3_NAMESPACE_ATTRIBUTE_PATTERN, " ")
      .replace(SAFE_DATA_IMAGE_PATTERN, "");
    if (EXTERNAL_URL_PATTERN.test(scannable) || LOOSE_URL_PATTERN.test(scannable)) {
      throw new Error("Template contains external URLs");
    }
    if (IMPORT_PATTERN.test(form)) {
      throw new Error("Template contains @import rules");
    }
  }
}

export type TemplateValidationResultT = {
  assetIds: Set<string>;
  warnings: string[];
};

/**
 * Remove CSS block comments before validation/rendering.
 *
 * @param css Raw CSS string.
 * @returns CSS without block comments.
 */
export function sanitizeTemplateCss(css: string): string {
  if (!css) {
    return "";
  }

  let result = "";
  let inComment = false;
  let inString: "'" | "\"" | null = null;
  let escaped = false;

  for (let i = 0; i < css.length; i += 1) {
    const char = css[i];
    const next = i + 1 < css.length ? css[i + 1] : "";

    if (inComment) {
      if (char === "*" && next === "/") {
        inComment = false;
        i += 1;
      }
      continue;
    }

    if (inString) {
      result += char;
      if (escaped) {
        escaped = false;
        continue;
      }
      if (char === "\\") {
        escaped = true;
        continue;
      }
      if (char === inString) {
        inString = null;
      }
      continue;
    }

    if (char === "'" || char === "\"") {
      inString = char;
      result += char;
      continue;
    }

    if (char === "/" && next === "*") {
      inComment = true;
      i += 1;
      continue;
    }

    result += char;
  }

  return result.trim();
}

/**
 * Validate HTML/CSS templates against a safe subset.
 *
 * The web app checks the same when a template is saved
 * (`lib/graphics-template-security.ts`); both run the cases in
 * `template-security-cases.json`, which has to stay the same in both repos.
 *
 * @param html Raw HTML template string.
 * @param css Raw CSS template string.
 * @returns Validation result with referenced asset ids.
 */
export function validateTemplate(html: string, css: string): TemplateValidationResultT {
  if (SCRIPT_PATTERN.test(html)) {
    throw new Error("Template HTML contains <script> tags");
  }
  if (EVENT_HANDLER_PATTERN.test(html)) {
    throw new Error("Template HTML contains inline event handlers");
  }
  if (IFRAME_PATTERN.test(html)) {
    throw new Error("Template HTML contains iframes");
  }
  if (OBJECT_PATTERN.test(html) || EMBED_PATTERN.test(html)) {
    throw new Error("Template HTML contains embed/object tags");
  }
  if (LINK_PATTERN.test(html)) {
    throw new Error("Template HTML contains <link> tags");
  }
  if (JAVASCRIPT_URL_PATTERN.test(html) || JAVASCRIPT_URL_PATTERN.test(css)) {
    throw new Error("Template contains javascript: URLs");
  }
  if (BASE_TAG_PATTERN.test(html)) {
    throw new Error("Template HTML contains <base> tags");
  }
  if (META_REFRESH_PATTERN.test(html)) {
    throw new Error("Template HTML contains meta refresh");
  }
  if (
    PROTOCOL_RELATIVE_ATTRIBUTE_PATTERN.test(html) ||
    PROTOCOL_RELATIVE_CSS_URL_PATTERN.test(html) ||
    PROTOCOL_RELATIVE_CSS_URL_PATTERN.test(css)
  ) {
    throw new Error("Template contains protocol-relative URLs");
  }
  // The URL scan runs on a copy with the benign identifier forms removed;
  // every structural check above ran on the ORIGINAL strings.
  const scannableHtml = html
    .replace(W3_NAMESPACE_ATTRIBUTE_PATTERN, " ")
    .replace(SAFE_DATA_IMAGE_PATTERN, "");
  const scannableCss = css.replace(SAFE_DATA_IMAGE_PATTERN, "");
  const htmlUrlMatch =
    scannableHtml.match(EXTERNAL_URL_PATTERN) ||
    scannableCss.match(EXTERNAL_URL_PATTERN);
  if (htmlUrlMatch) {
    throw new Error("Template contains external URLs");
  }
  if (STYLE_BREAKOUT_PATTERN.test(css)) {
    throw new Error("Template CSS contains </style> sequences");
  }
  if (IMPORT_PATTERN.test(css)) {
    throw new Error("Template CSS contains @import rules");
  }
  assertDecodedFormsAllowed(html, css);

  const assetIds = new Set<string>();
  const warnings: string[] = [];
  let embeddedImageBytes = 0;
  for (const match of `${html}\n${css}`.matchAll(SAFE_DATA_IMAGE_PATTERN)) {
    embeddedImageBytes += match[0].length;
  }
  if (embeddedImageBytes > EMBEDDED_IMAGE_WARN_BYTES) {
    warnings.push(
      `Template embeds ${Math.round(embeddedImageBytes / 1024)}KB of base64 image data; every send hauls this through the relay - prefer asset:// references or inline SVG vectors`
    );
  }
  const combined = `${html}\n${css}`;
  for (const match of combined.matchAll(ASSET_URL_PATTERN)) {
    if (match[1]) {
      assetIds.add(match[1]);
    }
  }

  if (FILTER_PATTERN.test(css)) {
    warnings.push("Template CSS uses filter; this can stress Chromium GPU rendering");
  }
  if (BACKDROP_FILTER_PATTERN.test(css)) {
    warnings.push("Template CSS uses backdrop-filter; this can stress Chromium GPU rendering");
  }
  for (const match of css.matchAll(BLUR_PATTERN)) {
    const value = Number(match[1]);
    if (Number.isFinite(value) && value >= LARGE_BLUR_PX) {
      warnings.push(`Template CSS uses large blur(${value}px)`);
      break;
    }
  }
  for (const declaration of css.matchAll(BOX_SHADOW_DECLARATION_PATTERN)) {
    const values = declaration[0].matchAll(PX_VALUE_PATTERN);
    for (const match of values) {
      const value = Number(match[1]);
      if (Number.isFinite(value) && value >= LARGE_BOX_SHADOW_PX) {
        warnings.push(`Template CSS uses large box-shadow radius/spread (${value}px)`);
        break;
      }
    }
    if (warnings.some((warning) => warning.includes("box-shadow"))) {
      break;
    }
  }
  if (ANIMATED_FILTER_PATTERN.test(css)) {
    warnings.push("Template CSS animates filter properties");
  }

  return { assetIds, warnings };
}
