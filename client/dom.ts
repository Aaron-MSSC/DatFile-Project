// DOM lookup helpers for the browser client. A required element that is
// missing from index.html throws an Error naming its selector, instead of the
// bare "Cannot read properties of null" TypeError the untyped code produced.
// Elements the code null-checks (optional elements) do not use these helpers.

declare global {
  interface DocumentEventMap {
    // Dispatched by DatAuth.switchView (auth-client.ts) on every view change.
    "dat:view-change": CustomEvent<{ targetId: string }>;
  }
}

function missingElement(selector: string): Error {
  return new Error(`Required page element is missing: ${selector}`);
}

/**
 * Looks up an element that is dereferenced straight away (while the module
 * sets up, or later in the same function). Throws when it is missing.
 */
export function requireElement<T extends Element = HTMLElement>(selector: string, root: ParentNode = document): T {
  const element = root.querySelector<T>(selector);
  if (!element) throw missingElement(selector);
  return element;
}

/**
 * Looks up an element now that is only dereferenced later, in functions that
 * run after setup. The returned function gives the element, or throws at that
 * point of use when it was missing, which is where the untyped code failed.
 */
export function laterElement<T extends Element = HTMLElement>(selector: string): () => T {
  const element = document.querySelector<T>(selector);
  return () => {
    if (!element) throw missingElement(selector);
    return element;
  };
}

/**
 * For an element the code null-checks in some places but dereferences without
 * a check in others: at those unchecked uses, gives the element or throws.
 */
export function presentElement<T extends Element>(element: T | null, selector: string): T {
  if (!element) throw missingElement(selector);
  return element;
}
