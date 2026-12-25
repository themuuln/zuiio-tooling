export interface ControlRowReport {
  /** Visible interactive controls found; 0 usually means the wrong page. */
  controls: number;
  /** Pairs of controls that share a row. */
  rows: number;
  /** One line per mismatch; empty when every row is consistent. */
  issues: string[];
}

/** Self-contained browser function: pass it to Playwright's `locator.evaluate`. */
export function measureControlRows(root: Element, options?: { tolerance?: number }): ControlRowReport;
