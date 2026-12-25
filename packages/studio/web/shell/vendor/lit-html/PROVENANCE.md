lit-html v3.2.1 (BSD-3-Clause, Google LLC; LICENSE beside this file): pinned prebuilt ES modules from the npm tarball lit-html-3.2.1.tgz, 2026-11-21.
These are the package's node/ build: the same code as its browser build, but it imports without a DOM (it guards globalThis.document), so the
places' modules also load in Node tests. Used by the Studio UI's places to draw HTML with escaping by default and keyed in-place updates.
No build step: the files import each other relatively.
Refresh: npm pack lit-html@<version>, copy node/<these files> unchanged, update the digests below and the vendor test.

SHA256:
5075ac7baf12bdad954f2b3c2b69a50b09ad39e014c78aa60f17c22c3dd18d75  lit-html.js
3344c4f41c69cd0701d3937e8f9ef90bd845614bf6456d0b8314b7c51d415b9d  directive.js
d24c7070fb8c63e5415a8157a3aa90d6284af9f80f0ce9ca3b9e1b8f3ba3e79f  directive-helpers.js
083140026ecd8665fedd15b17769f9d516252a9f1502f1e91e6967686ee82626  directives/repeat.js
b305f9066319d838db797abd5a4d871537277e25f35332702bfce4452c020ecf  directives/live.js
2a709c161cce854ffdb26e8eb0d778b5f42e986deccb2b5932bed36f05a067c9  directives/unsafe-html.js
2b66f9390afde29edfe4314daff93f01fb182e1178053e228120178987e5db75  LICENSE
