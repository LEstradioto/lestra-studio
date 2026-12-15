// Textos annotations: public entry. Rendering lives in markdown.mjs, quote anchoring in anchors.mjs,
// the mounted session in session.mjs (overlay.mjs paints it, reframe.mjs holds its Reframe actions).
export { renderBlockDocumentHtml } from "./text-annotations/markdown.mjs";
export { attachTextVoiceAnnotations, TextAnnotationSession } from "./text-annotations/session.mjs";
