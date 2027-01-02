/**
 * Page script that fills `{{key}}` placeholders, shared by the offscreen
 * renderer page and the browser-input page.
 *
 * The template is parsed first and values go into text nodes afterwards. A
 * value, or an empty placeholder, therefore never takes part in parsing: what
 * the template check saw is what the browser builds. Placeholders in
 * attributes and <style> elements are left as they are.
 *
 * @returns JavaScript source defining `fillPlaceholders(container, values)`.
 */
export function getPlaceholderRuntimeScript(): string {
  return `
      const PLACEHOLDER_PATTERN = /{{\\s*([\\w.-]+)\\s*}}/g;

      const resolvePlaceholder = (values, key) => {
        const value = key.split(".").reduce((acc, part) => {
          if (acc && typeof acc === "object" && part in acc) {
            return acc[part];
          }
          return undefined;
        }, values);
        return value === undefined || value === null ? "" : String(value);
      };

      const fillPlaceholders = (container, values) => {
        const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          if (!node.data.includes("{{")) continue;
          if (node.parentElement && node.parentElement.closest("style")) continue;
          node.data = node.data.replace(PLACEHOLDER_PATTERN, (_match, key) =>
            resolvePlaceholder(values, key)
          );
        }
      };
`;
}
