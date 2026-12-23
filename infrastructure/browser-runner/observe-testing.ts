/**
 * test-only re-exports of the observe pieces, bundled by packages/scarloop-cli/scripts/build-observe.mjs to
 * packages/scarloop-cli/test/dist/observe-testing.mjs (git-ignored, never shipped, imported by no runner or CLI file).
 */
export { hasHeader, responseKind, hasHeaderAsync, responseKindAsync, headersReadable } from './observe-headers.js';
export { shapeOf, tagOf, canonicalLeaf } from './observe-shape.js';
export { Observer, ownHostMatcher } from './observe.js';
