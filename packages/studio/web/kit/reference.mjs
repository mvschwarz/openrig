// The reference page's one script: the kit's own element modules, loaded as the release ships them, so the page shows
// exactly what consumers get, and it works under a strict script-src 'self'. Importing each module defines its element.
import "./or-icon.mjs";
import "./menu.mjs";
import "./drawer.mjs";
import { installButtonFeel } from "./button-feel.mjs";
import { installTabs } from "./tabs.mjs";
import { installTree } from "./tree.mjs";
import { installCopy } from "./copy.mjs";
import { installGraph } from "./graph.mjs";
import { installSearchKey } from "./search-key.mjs";
installButtonFeel(window);
for (const list of document.querySelectorAll('.or-tabs[role="tablist"][data-tabs]')) installTabs(list);
installTree(document);
installCopy(document);
for (const g of document.querySelectorAll(".or-graph")) installGraph(g);
installSearchKey(document);   // "/" moves to the first search showing the key hint
