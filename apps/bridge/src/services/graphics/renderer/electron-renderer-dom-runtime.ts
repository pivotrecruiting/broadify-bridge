import { randomUUID } from "node:crypto";
import { getStandardAnimationCss } from "./animation-css.js";
import { getApplyLayoutRuntimeScript } from "./layout-runtime.js";
import { buildRendererPagePolicy } from "./page-security.js";
import { getPlaceholderRuntimeScript } from "./placeholder-runtime.js";

// Design baseline for templates (format-agnostic rendering): the box of a
// layer that carries no canvas of its own.
const BASE_RENDER_WIDTH = 1920;
const BASE_RENDER_HEIGHT = 1080;

/**
 * Build the single offscreen renderer HTML runtime document.
 *
 * @returns HTML payload loaded into the hidden Electron BrowserWindow.
 */
/**
 * Resolve the CSS colour for a background mode.
 *
 * Kept in lockstep with resolveBackgroundColor() in the generated page script
 * below - the document needs the colour at BUILD time so the very first paint
 * already carries it, while the script needs it at runtime for later changes.
 *
 * @param mode Background mode.
 * @returns CSS colour value.
 */
export function resolveBackgroundCssColor(mode: string | null | undefined): string {
  if (mode === "green") return "#00FF00";
  if (mode === "black") return "#000000";
  if (mode === "white") return "#FFFFFF";
  return "transparent";
}

export function buildSingleWindowDocument(
  renderScale = 1,
  initialBackgroundMode: string | null = null,
  meetingPlane = false,
): string {
  const standardCss = JSON.stringify(getStandardAnimationCss());
  const applyLayoutRuntimeScript = getApplyLayoutRuntimeScript(renderScale);
  const placeholderRuntimeScript = getPlaceholderRuntimeScript();
  const perspectivePx = 1200 * renderScale;
  const nonce = randomUUID();
  return `<!DOCTYPE html>
<html>
  <head>
    <meta charset="utf-8" />
    <meta http-equiv="Content-Security-Policy" content="${buildRendererPagePolicy(nonce, meetingPlane)}" />
    <style>
      html, body {
        margin: 0;
        padding: 0;
        width: 100%;
        height: 100%;
        overflow: hidden;
        background: transparent;
      }
      #graphics-background {
        position: absolute;
        inset: 0;
        /* Baked in rather than applied by script afterwards: the offscreen
           window starts painting the moment the page loads, and those first
           paints go straight to the FrameBus. With a transparent start, an
           output without alpha published black frames until the script ran -
           a visible flash before the first graphic. */
        background: ${resolveBackgroundCssColor(initialBackgroundMode)};
      }
      #graphics-root {
        position: absolute;
        inset: 0;
        overflow: hidden;
        perspective: ${perspectivePx}px;
      }
    </style>
  </head>
  <body>
    <div id="graphics-background"></div>
    <div id="graphics-root"></div>
    <script nonce="${nonce}">
      const BASE_WIDTH = ${BASE_RENDER_WIDTH};
      const BASE_HEIGHT = ${BASE_RENDER_HEIGHT};
      const STANDARD_CSS = ${standardCss};
      const layers = new Map();

      const escapeHtml = (value) => {
        const str = value === undefined || value === null ? "" : String(value);
        return str
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;")
          .replace(/"/g, "&quot;")
          .replace(/'/g, "&#39;");
      };

${placeholderRuntimeScript}
      const getRootElement = (root) => {
        return (root && root.querySelector('[data-root="graphic"]')) || root;
      };

      const applyAnimationState = (element, animationClass, isExit) => {
        if (!element) return;
        if (!element.classList.contains("root")) {
          element.classList.add("root");
        }
        const classes = String(element.className || "")
          .split(/\\s+/)
          .filter((entry) => entry.length > 0);
        // Strip ONLY the runtime's own namespaced classes. Foreign templates
        // (AI-generated ones especially) carry their own anim-* classes for
        // their hand-written keyframes; stripping those cancelled a running
        // entrance mid-flight and the graphic visibly snapped.
        const currentAnimationClass = classes.find((entry) =>
          entry.startsWith("bfy-anim-"),
        );
        const nextClasses = classes.filter(
          (entry) => !entry.startsWith("bfy-anim-") && entry !== "state-enter" && entry !== "state-exit"
        );
        const nextAnimationClass =
          animationClass || currentAnimationClass || "bfy-anim-ease-out";
        if (nextAnimationClass) {
          nextClasses.push(nextAnimationClass);
        }
        if (isExit) {
          if (!nextClasses.includes("state-exit")) {
            nextClasses.push("state-exit");
          }
        } else if (!nextClasses.includes("state-enter")) {
          nextClasses.push("state-enter");
        }
        element.className = nextClasses.join(" ");
      };

      const parseAnimationTimeValues = (value) => {
        return String(value || "")
          .split(",")
          .map((entry) => String(entry || "").trim())
          .map((entry) => {
            if (!entry) {
              return 0;
            }
            if (entry.endsWith("ms")) {
              return Number.parseFloat(entry);
            }
            if (entry.endsWith("s")) {
              return Number.parseFloat(entry) * 1000;
            }
            const numericValue = Number.parseFloat(entry);
            return Number.isFinite(numericValue) ? numericValue : 0;
          })
          .map((valueInMs) => Number.isFinite(valueInMs) ? valueInMs : 0);
      };

      const getAnimatedElements = (rootElement) => {
        if (!rootElement) {
          return [];
        }
        const result = [];
        if (rootElement.matches && rootElement.matches("[data-animate]")) {
          result.push(rootElement);
        }
        if (rootElement.querySelectorAll) {
          rootElement.querySelectorAll("[data-animate]").forEach((node) => {
            result.push(node);
          });
        }
        return result;
      };

      const getExitDurationMs = (rootElement) => {
        const animatedElements = getAnimatedElements(rootElement);
        if (!animatedElements.length) {
          return 0;
        }
        let maxDuration = 0;
        animatedElements.forEach((element) => {
          const computedStyle = getComputedStyle(element);
          if (!computedStyle || computedStyle.animationName === "none") {
            return;
          }
          const names = String(computedStyle.animationName || "")
            .split(",")
            .map((entry) => String(entry || "").trim())
            .filter((entry) => entry && entry !== "none");
          if (!names.length) {
            return;
          }
          const durations = parseAnimationTimeValues(
            computedStyle.animationDuration,
          );
          const delays = parseAnimationTimeValues(
            computedStyle.animationDelay,
          );

          for (let index = 0; index < names.length; index += 1) {
            const duration = durations[index] ?? 0;
            const delay = delays[index] ?? 0;
            const totalMs = duration + delay;
            if (Number.isFinite(totalMs)) {
              maxDuration = Math.max(maxDuration, totalMs);
            }
          }
        });
        return maxDuration;
      };

      const waitForNextFrame = () =>
        new Promise((resolve) => {
          requestAnimationFrame(() => resolve(undefined));
        });

      const applyCssVariables = (host, vars) => {
        if (!host || !vars) return;
        Object.entries(vars).forEach(([key, value]) => {
          if (!key.startsWith("--")) return;
          host.style.setProperty(key, String(value));
        });
      };

      const applyTextContent = (root, textContent, textTypes) => {
        if (!root || !textContent) return;
        Object.entries(textContent).forEach(([key, value]) => {
          const target = root.querySelector('[data-bid="' + key + '"]');
          if (!target) return;
          const contentType = textTypes ? textTypes[key] : undefined;
          if (contentType === "list") {
            const items = String(value || "")
              .split("\\n")
              .map((item) => item.trim())
              .filter(Boolean);
            target.innerHTML = items.map((item) => "<li>" + escapeHtml(item) + "</li>").join("");
            return;
          }
          target.textContent = String(value ?? "");
        });
      };

${applyLayoutRuntimeScript}

      const resolveBackgroundColor = (mode) => {
        if (mode === "green") return "#00FF00";
        if (mode === "black") return "#000000";
        if (mode === "white") return "#FFFFFF";
        return "transparent";
      };

      const resolveClearColor = (color) => {
        if (!color || typeof color !== "object") return null;
        const r = Math.max(0, Math.min(255, Number(color.r)));
        const g = Math.max(0, Math.min(255, Number(color.g)));
        const b = Math.max(0, Math.min(255, Number(color.b)));
        const a = Math.max(0, Math.min(1, Number(color.a)));
        if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b) || !Number.isFinite(a)) {
          return null;
        }
        return "rgba(" + r + "," + g + "," + b + "," + a + ")";
      };

      const setBackground = (mode) => {
        const background = document.getElementById("graphics-background");
        if (!background) return;
        background.style.background = resolveBackgroundColor(mode);
      };
      window.__setBackground = setBackground;

      const setClearColor = (color) => {
        const background = document.getElementById("graphics-background");
        if (!background) return;
        const resolved = resolveClearColor(color);
        if (resolved) {
          background.style.background = resolved;
        }
      };
      window.__setClearColor = setClearColor;

      window.__createLayer = (payload) => {
        const root = document.getElementById("graphics-root");
        if (!root || !payload || !payload.layerId) return;
        let host = root.querySelector('[data-layer-id="' + payload.layerId + '"]');
        if (!host) {
          host = document.createElement("div");
          host.dataset.layerId = payload.layerId;
          host.style.position = "absolute";
          host.style.left = "0";
          host.style.top = "0";
          root.appendChild(host);
        }
        // The layer box - host and #graphic-root - has the size of the canvas
        // sent with the layer, else the 1920x1080 baseline. Set on every
        // create, so a re-send with another canvas (or none) resizes it.
        const canvas = resolveLayerCanvas(payload.canvas, BASE_WIDTH, BASE_HEIGHT);
        host.style.width = canvas.width + "px";
        host.style.height = canvas.height + "px";
        host.style.transformOrigin = "top left";
        if (payload.zIndex !== undefined && payload.zIndex !== null) {
          host.style.zIndex = String(payload.zIndex);
        }

        const existingLayer = layers.get(payload.layerId);
        let shadow = existingLayer?.shadow || host.shadowRoot;
        if (!shadow) {
          shadow = host.attachShadow({ mode: "closed" });
        }
        shadow.innerHTML = "";

        const style = document.createElement("style");
        style.textContent = STANDARD_CSS + "\\n" + String(payload.css || "");
        shadow.appendChild(style);

        const container = document.createElement("div");
        container.id = "graphic-root";
        container.style.width = canvas.width + "px";
        container.style.height = canvas.height + "px";
        shadow.appendChild(container);

        const template = String(payload.html || "");
        const hasPlaceholders = template.includes("{{");
        if (!hasPlaceholders) {
          container.innerHTML = template;
        }

        const layerState = {
          host,
          shadow,
          container,
          template,
          hasPlaceholders,
          values: payload.values || {},
          bindings: payload.bindings || {},
        };
        // Foreign-convention detection: a template that authors its own exit
        // on an .anim-out rule expects someone to add that class on removal.
        layerState.legacyExitClass = /\\.anim-out\\b/.test(String(payload.css || ""));
        layers.set(payload.layerId, layerState);

        if (payload.backgroundMode) {
          setBackground(payload.backgroundMode);
        }

        window.__updateValues(payload.layerId, payload.values || {}, payload.bindings || {});
        window.__updateLayout(payload.layerId, payload.layout || { x: 0, y: 0, scale: 1 }, payload.zIndex);
      };

      window.__updateValues = (layerId, values, bindings) => {
        const layer = layers.get(layerId);
        if (!layer) return;
        const nextValues = Object.assign({}, layer.values || {}, values || {});
        layer.values = nextValues;
        const nextBindings = Object.assign({}, layer.bindings || {}, bindings || {});
        layer.bindings = nextBindings;

        const container = layer.container;
        if (layer.hasPlaceholders) {
          container.innerHTML = layer.template;
          fillPlaceholders(container, nextValues);
        }

        const rootElement = getRootElement(container);
        applyAnimationState(rootElement, nextBindings.animationClass, false);
        applyTextContent(rootElement, nextBindings.textContent, nextBindings.textTypes);
        applyCssVariables(layer.host, nextBindings.cssVariables);
      };

      window.__updateLayout = (layerId, layout, zIndex) => {
        const layer = layers.get(layerId);
        if (!layer) return;
        if (zIndex !== undefined && zIndex !== null) {
          layer.host.style.zIndex = String(zIndex);
        }
        applyLayout(layer.host, layout);
      };

      // Convention-independent exit wait: ask Chromium which animations are
      // actually running instead of requiring [data-animate]. Infinite
      // (ambient) animations are ignored, and a 2s cap protects removal from
      // a runaway exit. Falls back to the [data-animate] duration scan where
      // getAnimations is unavailable.
      const waitForExitAnimations = async (rootElement) => {
        if (!rootElement) return;
        await waitForNextFrame();
        if (typeof rootElement.getAnimations !== "function") {
          const animatedElements = getAnimatedElements(rootElement);
          if (animatedElements.length > 0) {
            const exitMs = getExitDurationMs(rootElement);
            if (exitMs > 0) {
              await new Promise((resolve) => setTimeout(resolve, exitMs));
            }
          }
          return;
        }
        const running = rootElement
          .getAnimations({ subtree: true })
          .filter((animation) => {
            if (animation.playState !== "running" && animation.playState !== "pending") {
              return false;
            }
            try {
              const timing = animation.effect && animation.effect.getTiming
                ? animation.effect.getTiming()
                : null;
              if (timing && timing.iterations === Infinity) return false;
            } catch (e) {}
            return true;
          });
        if (running.length === 0) return;
        await Promise.race([
          Promise.allSettled(
            running.map((animation) => animation.finished.catch(() => null))
          ),
          new Promise((resolve) => setTimeout(resolve, 2000)),
        ]);
      };

      window.__removeLayer = async (layerId) => {
        const layer = layers.get(layerId);
        const host =
          layer?.host || document.querySelector('[data-layer-id="' + layerId + '"]');
        if (!host) {
          if (layer) {
            layers.delete(layerId);
          }
          return;
        }

        const container =
          layer?.container ||
          (host.shadowRoot ? host.shadowRoot.querySelector("#graphic-root") : null);
        const rootElement = getRootElement(container);
        if (rootElement) {
          applyAnimationState(rootElement, layer?.bindings?.animationClass, true);
          if (layer && layer.legacyExitClass) {
            // Trigger the template's own exit convention (anim-in -> anim-out).
            rootElement.classList.remove("anim-in");
            rootElement.classList.add("anim-out");
          }
        }

        await waitForExitAnimations(rootElement);

        host.remove();
        layers.delete(layerId);
      };
    </script>
  </body>
</html>`;
}
