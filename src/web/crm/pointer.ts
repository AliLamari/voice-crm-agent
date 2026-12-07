import type { Locator, Page } from "playwright";

import { config } from "../config";

/**
 * The agent's own pointer, drawn inside the CRM page.
 *
 * It is injected into the page rather than painted on our canvas: the screencast
 * already streams whatever the page shows, so the arrow, the ring and the click
 * wave reach the visitor with no pixel work and stay aligned with the CRM at any
 * canvas size. The layer is `pointer-events: none` at the highest z-index, so it
 * can never take a click meant for the app.
 *
 * Off unless the demo engine asks for it (`CRM_POINTER=1`): the gates drive the
 * same actions hundreds of times and must not pay an animation for each.
 */

const DURATION = 300;
const HOLD_MS = 6_000;
const ACCENT = "#2fa86b";

type Box = { x: number; y: number; width: number; height: number };

/** What the in-page layer exposes to the next evaluate call. */
type PointerApi = {
  x: number;
  y: number;
  place: (x: number, y: number) => void;
  /** The element under the arrow when it stopped: if it goes, the arrow does. */
  anchor: Element | null;
  ring: (box: Box, ms: number) => void;
  ripple: (x: number, y: number) => void;
};

/** In-page layer, installed once per document and re-used afterwards. */
function installLayer(input: { accent: string }): void {
  const view = window as unknown as { __agentPointer?: PointerApi };
  const existing = document.getElementById("agent-pointer");
  if (existing && view.__agentPointer) {
    // A repaint can move the host out of the tree; the handle stays valid.
    if (!existing.isConnected) (document.body ?? document.documentElement).appendChild(existing);
    return;
  }

  const host = document.createElement("div");
  host.id = "agent-pointer";
  host.setAttribute("aria-hidden", "true");
  host.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:2147483647;";
  host.innerHTML = [
    // Green, not the operating system's black: the visitor must never mistake
    // the agent's hand for their own. Same accent as the ring and the click.
    `<svg width="22" height="28" viewBox="0 0 20 26" style="position:absolute;left:0;top:0;overflow:visible;transition:opacity 180ms ease-out;filter:drop-shadow(0 1px 3px rgba(0,0,0,0.4))">`,
    `<path d="M3 2 L3 20.5 L7.6 15.6 L10.6 22.6 L13.4 21.4 L10.5 14.6 L16.6 14.2 Z" fill="${input.accent}" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"/></svg>`,
    `<div data-role="ring" style="position:absolute;display:none;box-sizing:border-box;border:2px solid ${input.accent};border-radius:6px;background:rgba(47,168,107,0.12)"></div>`,
    `<div data-role="ripple" style="position:absolute;display:none;box-sizing:border-box;border:2px solid ${input.accent};border-radius:50%"></div>`,
  ].join("");
  (document.body ?? document.documentElement).appendChild(host);

  const arrow = host.querySelector("svg") as SVGSVGElement;
  const ring = host.querySelector('[data-role="ring"]') as HTMLElement;
  const ripple = host.querySelector('[data-role="ripple"]') as HTMLElement;
  let ringTimer = 0;
  let idleTimer = 0;
  const IDLE_MS = 4_000;

  // The hand is not a permanent ornament. After a few quiet seconds it fades,
  // and the next move, ring or click brings it back; a ring or a wave on screen
  // means something is still being shown, so the hand stays while they run.
  const resetIdle = () => {
    window.clearTimeout(idleTimer);
    idleTimer = window.setTimeout(() => {
      if (ring.style.display === "block" || ripple.style.display === "block") {
        resetIdle();
        return;
      }
      arrow.style.opacity = "0";
    }, IDLE_MS);
  };

  view.__agentPointer = {
    x: window.innerWidth * 0.5,
    y: window.innerHeight * 0.62,
    anchor: null,
    place(x, y) {
      this.x = x;
      this.y = y;
      arrow.style.transform = `translate(${x - 3}px, ${y - 2}px)`;
      // A move is a hand doing something: whatever it was left over is over.
      arrow.style.opacity = "1";
      resetIdle();
    },
    ring(box, ms) {
      ring.style.display = "block";
      ring.style.left = `${box.x - 4}px`;
      ring.style.top = `${box.y - 4}px`;
      ring.style.width = `${box.width + 8}px`;
      ring.style.height = `${box.height + 8}px`;
      window.clearTimeout(ringTimer);
      if (ms > 0) ringTimer = window.setTimeout(() => (ring.style.display = "none"), ms);
      resetIdle();
    },
    ripple(x, y) {
      resetIdle();
      const started = performance.now();
      const spread = (at: number, size: number, alpha: number) => {
        ripple.style.display = "block";
        ripple.style.left = `${x - size / 2}px`;
        ripple.style.top = `${y - size / 2}px`;
        ripple.style.width = `${size}px`;
        ripple.style.height = `${size}px`;
        ripple.style.opacity = String(alpha);
      };
      const step = () => {
        const t = Math.min(1, (performance.now() - started) / 380);
        spread(t, 8 + 38 * t, 0.9 * (1 - t));
        if (t < 1) requestAnimationFrame(step);
        else ripple.style.display = "none";
      };
      requestAnimationFrame(step);
    },
  };
  view.__agentPointer?.place(window.innerWidth * 0.5, window.innerHeight * 0.62);
  resetIdle();
  // The button under the hand can go away on its own (a dialog closing, a list
  // repainting). A pointer floating over nothing reads as a glitch, so it fades
  // until the next move puts it somewhere real.
  window.setInterval(() => {
    const api = view.__agentPointer;
    if (!api?.anchor) return;
    if (api.anchor.isConnected && api.anchor.getClientRects().length > 0) return;
    api.anchor = null;
    arrow.style.opacity = "0";
  }, 250);
}

/** Glides the arrow to the middle of the box; resolves on arrival. */
function movePointer(input: { box: Box; duration: number }): Promise<void> {
  const state = (window as unknown as { __agentPointer: PointerApi }).__agentPointer;
  const from = { x: state.x, y: state.y };
  const to = { x: input.box.x + input.box.width / 2, y: input.box.y + input.box.height / 2 };
  const started = performance.now();
  return new Promise<void>((resolve) => {
    // A hidden page parks requestAnimationFrame; the timer is the floor that
    // keeps an action from waiting on a frame that will never come.
    const fallback = window.setTimeout(() => {
      state.place(to.x, to.y);
      resolve();
    }, input.duration + 500);
    const step = () => {
      const t = Math.min(1, (performance.now() - started) / input.duration);
      const eased = 1 - Math.pow(1 - t, 3);
      state.place(from.x + (to.x - from.x) * eased, from.y + (to.y - from.y) * eased);
      if (t < 1) requestAnimationFrame(step);
      else {
        window.clearTimeout(fallback);
        // What the arrow is now over: if that element disappears, the arrow
        // fades instead of hanging over an empty spot.
        state.anchor = document.elementFromPoint(to.x, to.y);
        resolve();
      }
    };
    requestAnimationFrame(step);
  });
}

function showRing(input: { box: Box; ms: number }): void {
  (window as unknown as { __agentPointer: PointerApi }).__agentPointer.ring(input.box, input.ms);
}

function clickWave(input: { box: Box }): void {
  const state = (window as unknown as { __agentPointer: PointerApi }).__agentPointer;
  state.ripple(input.box.x + input.box.width / 2, input.box.y + input.box.height / 2);
}

/** Where the target sits right now, scrolled into view; null when it has no size. */
async function boxOf(target: Locator): Promise<Box | null> {
  await target.scrollIntoViewIfNeeded({ timeout: 3_000 }).catch(() => {});
  const box = await target.boundingBox().catch(() => null);
  if (!box || box.width < 1 || box.height < 1) return null;
  return { x: box.x, y: box.y, width: box.width, height: box.height };
}

/** Moves the arrow to the target and stops there. */
export async function pointAt(page: Page, target: Locator): Promise<void> {
  if (!config.crm.pointer) return;
  const box = await boxOf(target);
  if (!box) return;
  await page.evaluate(installLayer, { accent: ACCENT }).catch(() => {});
  await page.evaluate(movePointer, { box, duration: DURATION }).catch(() => {});
}

/** Points at the target, lands the click, and leaves a short wave behind. */
export async function clickWithPointer(
  page: Page,
  target: Locator,
  options?: { timeout?: number },
): Promise<void> {
  if (!config.crm.pointer) {
    await target.click(options);
    return;
  }
  const box = await boxOf(target);
  if (box) {
    await page.evaluate(installLayer, { accent: ACCENT }).catch(() => {});
    await page.evaluate(movePointer, { box, duration: DURATION }).catch(() => {});
    await page.evaluate(clickWave, { box }).catch(() => {});
  }
  await target.click(options);
}

/** Rings the target and keeps the ring for `ms` — the "where is X?" answer. */
export async function highlightTarget(page: Page, target: Locator, ms = HOLD_MS): Promise<void> {
  if (!config.crm.pointer) return;
  const box = await boxOf(target);
  if (!box) return;
  await page.evaluate(installLayer, { accent: ACCENT }).catch(() => {});
  await page.evaluate(showRing, { box, ms }).catch(() => {});
}

/**
 * Hover feedback for the visitor's own mouse: the nearest clickable ancestor
 * gets a green frame and the panel's cursor becomes a hand. It runs inside the
 * page, so it follows the hand at frame rate with no round trip per movement;
 * the only message is a state flip, and only when it flips.
 */
function hoverScript(input: { accent: string }): void {
  const view = window as unknown as {
    __agentHover?: (on: boolean) => void;
    __agentHoverClear?: () => void;
    __agentHoverReady?: boolean;
  };
  if (view.__agentHoverReady) return;
  view.__agentHoverReady = true;

  const frame = document.createElement("div");
  frame.id = "agent-hover";
  frame.setAttribute("aria-hidden", "true");
  frame.style.cssText = [
    "position:fixed",
    "display:none",
    "box-sizing:border-box",
    "pointer-events:none",
    "z-index:2147483646",
    `border:2px solid ${input.accent}`,
    "border-radius:6px",
    "background:rgba(47,168,107,0.12)",
  ].join(";");

  const mount = () => {
    if (!frame.isConnected) (document.body ?? document.documentElement).appendChild(frame);
  };
  if (document.body) mount();
  else document.addEventListener("DOMContentLoaded", mount, { once: true });

  const CLICKABLE = "a[href],button,[role='button'],[data-action],input:not([type='hidden']),select,textarea";
  let current: Element | null = null;
  let hand = false;

  // The nearest thing a person could press, if it is really on screen.
  const clickableOf = (node: Element | null): Element | null => {
    let element: Element | null = node;
    while (element && element !== document.body && element !== document.documentElement) {
      if (element.id === "agent-pointer" || element.id === "agent-hover") return null;
      if (element.matches(CLICKABLE)) {
        const rect = element.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) return element;
      }
      element = element.parentElement;
    }
    return null;
  };

  const setHand = (on: boolean) => {
    if (on === hand) return;
    hand = on;
    view.__agentHover?.(on);
  };

  const draw = (element: Element | null) => {
    if (!element) {
      frame.style.display = "none";
      setHand(false);
      return;
    }
    const rect = element.getBoundingClientRect();
    mount();
    frame.style.display = "block";
    frame.style.left = `${rect.left - 3}px`;
    frame.style.top = `${rect.top - 3}px`;
    frame.style.width = `${rect.width + 6}px`;
    frame.style.height = `${rect.height + 6}px`;
    setHand(true);
  };

  document.addEventListener(
    "pointermove",
    (event) => {
      const next = clickableOf(event.target as Element | null);
      if (next === current) return;
      current = next;
      draw(next);
    },
    true,
  );
  // Scrolling moves the element under a still hand.
  document.addEventListener(
    "scroll",
    () => {
      if (current?.isConnected) draw(current);
    },
    { capture: true, passive: true },
  );
  // The hand is gone. Everything that can mean "not over the page any more"
  // clears the frame, because the last clamped move still targets the element
  // at the edge and would leave it framed for good.
  const clear = () => {
    current = null;
    draw(null);
  };
  view.__agentHoverClear = clear;
  document.addEventListener("pointerleave", clear);
  // A tab switch or a click into the browser chrome takes the pointer away
  // without a pointer event on this document.
  window.addEventListener("blur", clear);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) clear();
  });
  // A button that goes away (a dialog closed under the hand) takes its frame
  // with it: nothing moves the pointer, so without this the frame stayed on the
  // screen where the button used to be.
  window.setInterval(() => {
    if (!current) return;
    if (!current.isConnected || current.getClientRects().length === 0) {
      current = null;
      draw(null);
    }
  }, 250);
  window.addEventListener("resize", () => {
    if (current?.isConnected) draw(current);
  });
}

/** Installs the hover frame now and on every document the CRM loads next. */
export async function installHover(page: Page): Promise<void> {
  if (!config.crm.pointer) return;
  const context = page.context();
  await context.addInitScript(hoverScript, { accent: ACCENT }).catch(() => {});
  await page.evaluate(hoverScript, { accent: ACCENT }).catch(() => {});
}
