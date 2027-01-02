import { sanitizeTemplateCss, validateTemplate } from "./template-sanitizer.js";
import { readFileSync } from "node:fs";
import path from "node:path";

type SecurityCaseT = { name: string; html: string; css: string };
const securityCases = JSON.parse(
  readFileSync(path.join(__dirname, "template-security-cases.json"), "utf-8"),
) as { accepted: SecurityCaseT[]; rejected: SecurityCaseT[] };

describe("sanitizeTemplateCss", () => {
  it("returns empty string for empty input", () => {
    expect(sanitizeTemplateCss("")).toBe("");
    expect(sanitizeTemplateCss("   ")).toBe("");
  });

  it("removes block comments", () => {
    expect(sanitizeTemplateCss("a { color: red; } /* comment */ b {}")).toBe(
      "a { color: red; }  b {}"
    );
  });

  it("removes block comment; first */ closes comment", () => {
    expect(sanitizeTemplateCss("/* outer /* inner */ outer */ .x{}")).toBe(
      "outer */ .x{}"
    );
  });

  it("preserves strings containing comment-like sequences", () => {
    expect(sanitizeTemplateCss('a { content: "/* not a comment */"; }')).toBe(
      'a { content: "/* not a comment */"; }'
    );
  });

  it("preserves single-quoted strings", () => {
    expect(sanitizeTemplateCss("a { font: 'Arial'; }")).toBe(
      "a { font: 'Arial'; }"
    );
  });

  it("preserves escaped quotes in strings", () => {
    expect(sanitizeTemplateCss('a { content: "say \\"hi\\""; }')).toBe(
      'a { content: "say \\"hi\\""; }'
    );
  });

  it("trims result", () => {
    expect(sanitizeTemplateCss("  .foo { }  ")).toBe(".foo { }");
  });
});

describe("validateTemplate SVG and embedded images", () => {
  it("accepts inline SVG with W3C namespace declarations", () => {
    // Field blocker: a vector-logo template was rejected as "external URL"
    // over xmlns="http://www.w3.org/2000/svg" - a namespace IDENTIFIER that
    // is never fetched. Inline SVG is the primary way customer logos work.
    const html =
      '<div><svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 10 10"><path d="M0 0h10v10z"/></svg></div>';
    expect(() => validateTemplate(html, "")).not.toThrow();
  });

  it("accepts base64 raster images and warns when they are large", () => {
    const small = '<img src="data:image/png;base64,AAAA"/>';
    expect(() => validateTemplate(small, "")).not.toThrow();

    const big = `<img src="data:image/png;base64,${"A".repeat(300_000)}"/>`;
    const result = validateTemplate(big, "");
    expect(result.warnings.join(" ")).toContain("base64 image data");
  });

  it("still rejects genuinely external URLs", () => {
    expect(() =>
      validateTemplate('<img src="http://evil.example/logo.png"/>', "")
    ).toThrow("external URL");
    expect(() =>
      validateTemplate("<div/>", "body{background:url(https://evil.example/a.png)}")
    ).toThrow("external URL");
  });

  it("still rejects non-raster data URIs and foreign xmlns hosts", () => {
    expect(() =>
      validateTemplate('<iframe src="x"/><a href="data:text/html;base64,AA">x</a>', "")
    ).toThrow();
    expect(() =>
      validateTemplate('<a href="data:text/html;base64,AA">x</a>', "")
    ).toThrow("external URL");
    expect(() =>
      validateTemplate('<img src="data:image/svg+xml;base64,AA"/>', "")
    ).toThrow("external URL");
    expect(() =>
      validateTemplate('<div xmlns="http://evil.example/ns">x</div>', "")
    ).toThrow("external URL");
  });
});

describe("validateTemplate protocol-relative and navigation vectors", () => {
  // EXTERNAL_URL_PATTERN only knew explicit schemes, so protocol-relative
  // URLs (//host/...), ws(s):, blob:, <base> and meta refresh slipped past
  // the single sanitizer gate. The renderer loads templates as data:text/html
  // (where //host likely does not resolve), but the sanitizer is defense in
  // depth and must not rely on that.
  it("rejects protocol-relative URLs in HTML attributes", () => {
    expect(() =>
      validateTemplate('<img src="//evil.example/x.png">', "")
    ).toThrow("Template contains protocol-relative URLs");
    expect(() =>
      validateTemplate("<a href='//evil.example'>x</a>", "")
    ).toThrow("Template contains protocol-relative URLs");
    expect(() =>
      validateTemplate('<img srcset="//evil.example/a.png 1x">', "")
    ).toThrow("Template contains protocol-relative URLs");
  });

  it("rejects protocol-relative URLs in CSS url()", () => {
    expect(() =>
      validateTemplate("<div/>", ".root{background:url(//evil.example/x)}")
    ).toThrow("Template contains protocol-relative URLs");
    expect(() =>
      validateTemplate("<div/>", ".root{background:url( '//evil' )}")
    ).toThrow("Template contains protocol-relative URLs");
  });

  it("rejects ws(s): and blob: URLs as external", () => {
    expect(() =>
      validateTemplate('<a href="wss://evil.example">x</a>', "")
    ).toThrow("Template contains external URLs");
    expect(() =>
      validateTemplate("<div/>", ".x{background:url(blob:abc)}")
    ).toThrow("Template contains external URLs");
  });

  it("rejects <base> tags", () => {
    expect(() =>
      validateTemplate('<base href="/x"><div>x</div>', "")
    ).toThrow("Template HTML contains <base> tags");
  });

  it("rejects meta refresh regardless of case", () => {
    expect(() =>
      validateTemplate(
        '<meta http-equiv="refresh" content="0;url=//evil"><div>x</div>',
        ""
      )
    ).toThrow("Template HTML contains meta refresh");
    expect(() =>
      validateTemplate(
        '<META HTTP-EQUIV=refresh content="0;url=//evil"><div>x</div>',
        ""
      )
    ).toThrow("Template HTML contains meta refresh");
  });

  it("still accepts benign double slashes and identifiers", () => {
    expect(() => validateTemplate("<p>a // b</p>", "")).not.toThrow();
    expect(() =>
      validateTemplate('<div data-root="graphic">/* comment */</div>', "")
    ).not.toThrow();
    expect(() =>
      validateTemplate(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"></svg>',
        ""
      )
    ).not.toThrow();
    expect(() =>
      validateTemplate("<div/>", ".x{background:url(asset://abc123)}")
    ).not.toThrow();
    // Only url( and URL-bearing attributes are checked; a // inside a CSS
    // string value is prose, not a reference.
    expect(() =>
      validateTemplate("<div/>", '.x::after{content: "//"}')
    ).not.toThrow();
  });
});

describe("validateTemplate", () => {
  const validHtml = "<div>Hello</div>";
  const validCss = ".foo { color: red; }";

  it("returns assetIds from asset:// URLs in html and css", () => {
    const result = validateTemplate(
      '<div><img src="asset://logo-1"></div>',
      ".bg { background: url(asset://bg-2); }"
    );
    expect(result.assetIds).toEqual(new Set(["logo-1", "bg-2"]));
    expect(result.warnings).toEqual([]);
  });

  it("returns empty assetIds when no asset URLs", () => {
    const result = validateTemplate(validHtml, validCss);
    expect(result.assetIds).toEqual(new Set());
  });

  it("throws on <script> in html", () => {
    expect(() =>
      validateTemplate("<div><script>alert(1)</script></div>", validCss)
    ).toThrow("Template HTML contains <script> tags");
  });

  it("throws on inline event handlers", () => {
    expect(() =>
      validateTemplate('<div onclick="alert(1)">x</div>', validCss)
    ).toThrow("Template HTML contains inline event handlers");
  });

  it("throws on iframe", () => {
    expect(() =>
      validateTemplate("<div><iframe src='x'></iframe></div>", validCss)
    ).toThrow("Template HTML contains iframes");
  });

  it("throws on object/embed tags", () => {
    expect(() =>
      validateTemplate("<div><object data='x'></object></div>", validCss)
    ).toThrow("Template HTML contains embed/object tags");
    expect(() =>
      validateTemplate("<div><embed src='x'></embed></div>", validCss)
    ).toThrow("Template HTML contains embed/object tags");
  });

  it("throws on link tags", () => {
    expect(() =>
      validateTemplate("<div><link rel='stylesheet' href='x'></div>", validCss)
    ).toThrow("Template HTML contains <link> tags");
  });

  it("throws on javascript: URLs in html", () => {
    expect(() =>
      validateTemplate('<a href="javascript:void(0)">x</a>', validCss)
    ).toThrow("Template contains javascript: URLs");
  });

  it("throws on javascript: URLs in css", () => {
    expect(() =>
      validateTemplate(validHtml, "a { background: url(javascript:alert(1)); }")
    ).toThrow("Template contains javascript: URLs");
  });

  it("throws on external URLs in html", () => {
    expect(() =>
      validateTemplate('<a href="https://evil.com">x</a>', validCss)
    ).toThrow("Template contains external URLs");
  });

  it("throws on external URLs in css", () => {
    expect(() =>
      validateTemplate(validHtml, "a { background: url(https://evil.com/x); }")
    ).toThrow("Template contains external URLs");
  });

  it("throws on data: URLs that are not base64 raster images", () => {
    // Deliberate behaviour change: data:image/(png|jpeg|...);base64 is now
    // permitted - self-contained templates embed logos that way. Everything
    // else stays blocked.
    expect(() =>
      validateTemplate('<img src="data:text/plain;base64,abc">', validCss)
    ).toThrow("Template contains external URLs");
  });

  it("throws on </style> in css", () => {
    expect(() =>
      validateTemplate(validHtml, ".x { } </style> <script>")
    ).toThrow("Template CSS contains </style> sequences");
  });

  it("throws on @import in css", () => {
    expect(() =>
      validateTemplate(validHtml, "@import url('other.css'); .x{}")
    ).toThrow("Template CSS contains @import rules");
  });

  it("accepts valid html and css", () => {
    const result = validateTemplate(validHtml, validCss);
    expect(result).toEqual({ assetIds: new Set(), warnings: [] });
  });

  it("warns on GPU-expensive CSS without rejecting it", () => {
    const result = validateTemplate(
      validHtml,
      "@keyframes fx { from { filter: blur(0px); } to { filter: blur(48px); } } .x { backdrop-filter: blur(48px); box-shadow: 0 0 120px black; }"
    );

    expect(result.assetIds).toEqual(new Set());
    expect(result.warnings).toEqual(
      expect.arrayContaining([
        expect.stringContaining("filter"),
        expect.stringContaining("backdrop-filter"),
        expect.stringContaining("large blur"),
        expect.stringContaining("large box-shadow"),
        expect.stringContaining("animates filter"),
      ])
    );
  });
});

// Shared with the web app: the same file is in its `lib/`.
describe("validateTemplate: cases shared with the web app", () => {
  it.each(securityCases.accepted)("accepts: $name", ({ html, css }) => {
    expect(() => validateTemplate(html, css)).not.toThrow();
  });

  it.each(securityCases.rejected)("rejects: $name", ({ html, css }) => {
    expect(() => validateTemplate(html, css)).toThrow();
  });
});
