// The one error type of the site memory. Every refusal carries a stable `.code` so the caller (and the AI reading the
// GUIDE line) knows exactly which fact about the store is missing or wrong, and can find it again, instead of guessing
// from a message. Messages name the file (and the 1-based line where one applies); they never hold a key, a subkey, a
// hash input or any value read from a page.

export class SiteStoreError extends Error {
  /** @param {string} code @param {string} [detail] */
  constructor(code, detail) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'SiteStoreError';
    this.code = code;
  }
}

/** @returns {never} */
export const fail = (code, detail) => { throw new SiteStoreError(code, detail); };
