import { TIER1_COMPOSITOR_CSS } from './styles';

export const STYLE_ELEMENT_ID = 'ge-tier1-ui-styles';

interface DocumentStyleRecord {
  count: number;
  sheet?: CSSStyleSheet;
  styleEl?: HTMLStyleElement;
}

const DOCUMENT_STYLE_RECORDS = new WeakMap<Document, DocumentStyleRecord>();

/**
 * Acquires the shared constructable `CSSStyleSheet` (`adoptedStyleSheets`) for `doc` with reference
 * counting so strict CSP (`style-src 'self'`) passes with zero `<style>` tags and zero inline styles.
 * Falls back to `<style nonce="...">` only on legacy hosts lacking constructable stylesheets.
 */
export function acquireSharedStyles(doc: Document, cspNonce?: string): void {
  const existingRecord = DOCUMENT_STYLE_RECORDS.get(doc);
  if (existingRecord) {
    existingRecord.count += 1;
    return;
  }

  const sheetCtor =
    doc.defaultView?.CSSStyleSheet ??
    (typeof CSSStyleSheet === 'function' ? CSSStyleSheet : undefined);
  if (
    sheetCtor &&
    typeof sheetCtor.prototype?.replaceSync === 'function' &&
    Array.isArray((doc as unknown as { adoptedStyleSheets?: unknown }).adoptedStyleSheets)
  ) {
    try {
      const sheet = new sheetCtor();
      sheet.replaceSync(TIER1_COMPOSITOR_CSS);
      doc.adoptedStyleSheets = [...doc.adoptedStyleSheets, sheet];
      DOCUMENT_STYLE_RECORDS.set(doc, { count: 1, sheet });
      return;
    } catch {
      // Fall through to `<style>` fallback on legacy/jsdom hosts without constructable sheets
    }
  }

  const existingEl = doc.getElementById(STYLE_ELEMENT_ID) as HTMLStyleElement | null;
  if (existingEl) {
    DOCUMENT_STYLE_RECORDS.set(doc, { count: 1, styleEl: existingEl });
    return;
  }
  const style = doc.createElement('style');
  style.id = STYLE_ELEMENT_ID;
  if (cspNonce) {
    style.nonce = cspNonce;
  }
  style.textContent = TIER1_COMPOSITOR_CSS;
  doc.head.appendChild(style);
  DOCUMENT_STYLE_RECORDS.set(doc, { count: 1, styleEl: style });
}

export function releaseSharedStyles(doc: Document): void {
  const rec = DOCUMENT_STYLE_RECORDS.get(doc);
  if (!rec) return;
  rec.count = Math.max(0, rec.count - 1);
  if (rec.count === 0) {
    DOCUMENT_STYLE_RECORDS.delete(doc);
    if (
      rec.sheet &&
      Array.isArray((doc as unknown as { adoptedStyleSheets?: unknown }).adoptedStyleSheets)
    ) {
      doc.adoptedStyleSheets = doc.adoptedStyleSheets.filter((s) => s !== rec.sheet);
    }
    if (rec.styleEl) {
      rec.styleEl.remove();
    } else {
      doc.getElementById(STYLE_ELEMENT_ID)?.remove();
    }
  }
}
