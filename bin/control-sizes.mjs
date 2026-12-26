/**
 * Finds controls that share a row but render at different heights or on
 * different centre lines.
 *
 * Runs in the browser through Playwright's `evaluate`, so it must stay
 * self-contained: no imports and no references to module scope.
 *
 * @param {Element} root
 * @param {{ tolerance?: number }} [options]
 * @returns {{ controls: number, rows: number, issues: string[] }}
 */
export function measureControlRows(root, options) {
  const tolerance = options?.tolerance ?? 1;
  // Taller boxes are panels, cards or columns, not parts of a control row.
  const MAX_CONTROL = 72;
  // A border plus a few pixels of padding: a track around its control.
  const MAX_TRACK_INSET = 12;
  const CONTROLS = [
    "button",
    "select",
    "a[href]",
    "input:not([type=hidden]):not([type=checkbox]):not([type=radio]):not([type=range]):not([type=file])",
    "label:has(input[type=radio], input[type=checkbox])",
    "[role=button]",
    "[role=combobox]",
    "[role=tab]",
    "[role=radio]",
  ].join(",");
  const EXCLUDED = "[role=switch],[role=checkbox],[role=slider],[aria-hidden=true],[inert]";
  const GROUPS = "fieldset,[role=group],[role=radiogroup],[role=tablist]";

  const rectOf = (el) => el.getBoundingClientRect();
  const visible = (el) => {
    const rect = rectOf(el);
    return (
      rect.width > 1 &&
      rect.height > 1 &&
      el.checkVisibility({ opacityProperty: true, visibilityProperty: true })
    );
  };
  const transparent = (color) =>
    color === "transparent" || /[,/]\s*0(\.0+)?%?\s*\)$/.test(color.replace(/^rgb\(.*\)$/, ""));
  const painted = (el) => {
    const style = getComputedStyle(el);
    const border = ["Top", "Bottom"].some(
      (side) =>
        parseFloat(style[`border${side}Width`]) > 0 &&
        style[`border${side}Style`] !== "none" &&
        !transparent(style[`border${side}Color`]),
    );
    return border || !transparent(style.backgroundColor) || style.boxShadow !== "none";
  };

  const controls = [...root.querySelectorAll(CONTROLS)].filter(
    (el) => visible(el) && !el.closest(EXCLUDED),
  );

  // The box a person sees: a segmented track or field shell, not its items.
  const shellOf = (control) => {
    let shell = painted(control) ? control : null;
    for (let el = control.parentElement; el && el !== root; el = el.parentElement) {
      const rect = rectOf(el);
      if (rect.height > MAX_CONTROL) break;
      if (!painted(el)) continue;
      const paintedControls = controls.filter((item) => el.contains(item) && painted(item));
      const inset = rect.height - rectOf(shell ?? control).height;
      const track = el.matches(GROUPS) || (inset <= MAX_TRACK_INSET && paintedControls.length <= 1);
      if (track) shell = el;
    }
    return shell && rectOf(shell).height <= MAX_CONTROL ? shell : null;
  };

  const shells = [...new Set(controls.map(shellOf).filter(Boolean))].filter(
    (shell, _, all) => !all.some((other) => other !== shell && other.contains(shell)),
  );

  const exempt = (el) => {
    const owner = el.closest("[data-size-ok]");
    return Boolean(owner?.getAttribute("data-size-ok").trim());
  };
  const describe = (el) => {
    const slot = el.getAttribute("data-slot");
    const name = (el.getAttribute("aria-label") || el.textContent || el.getAttribute("placeholder") || "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 32);
    return `<${el.tagName.toLowerCase()}${slot ? ` data-slot="${slot}"` : ""}>${name ? ` "${name}"` : ""}`;
  };

  // Two shells share a row when their nearest common ancestor lays compact
  // branches side by side. A sidebar beside a page has tall branches.
  const sharedRow = (a, b) => {
    let row = a.parentElement;
    while (row && !row.contains(b)) row = row.parentElement;
    if (!row) return null;
    const branch = (el) => [...row.children].find((child) => child.contains(el));
    for (const el of [a, b]) {
      const box = branch(el);
      if (box && getComputedStyle(box).display !== "contents" && rectOf(box).height > MAX_CONTROL) {
        return null;
      }
    }
    const ra = rectOf(a);
    const rb = rectOf(b);
    const overlap = Math.min(ra.bottom, rb.bottom) - Math.max(ra.top, rb.top);
    const apart = ra.right <= rb.left + 1 || rb.right <= ra.left + 1;
    return apart && overlap > Math.min(ra.height, rb.height) / 2 ? row : null;
  };

  let rows = 0;
  const issues = new Set();
  for (let i = 0; i < shells.length; i++) {
    for (let j = i + 1; j < shells.length; j++) {
      const [a, b] = [shells[i], shells[j]];
      if (!sharedRow(a, b)) continue;
      rows++;
      if (exempt(a) || exempt(b)) continue;
      const ra = rectOf(a);
      const rb = rectOf(b);
      const height = Math.abs(ra.height - rb.height);
      const centre = Math.abs((ra.top + ra.bottom) / 2 - (rb.top + rb.bottom) / 2);
      const px = (value) => `${Math.round(value * 10) / 10}px`;
      if (height > tolerance) {
        issues.add(`height ${px(ra.height)} vs ${px(rb.height)}: ${describe(a)} beside ${describe(b)}`);
      } else if (centre > tolerance) {
        issues.add(`centres ${px(centre)} apart: ${describe(a)} beside ${describe(b)}`);
      }
    }
  }
  return { controls: controls.length, rows, issues: [...issues] };
}
