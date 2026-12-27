import { convertDaemonTreeToUiSnapshot } from "../ui-daemon.js";
import { isActionableUiElement } from "./elements.js";
import { computeUiStateHash } from "./hash.js";
import { isUiLoadingIndicator, loadingTrees } from "./readiness.js";
import type { UiSnapshot } from "./types.js";

export function daemonSnapshot(
  serial: string,
  tree: Parameters<typeof convertDaemonTreeToUiSnapshot>[1],
  maxNodes: number,
): UiSnapshot {
  // The daemon converter retains unlabeled indicators. Apply the useful-node cap after pruning.
  const snapshot = convertDaemonTreeToUiSnapshot(serial, tree, { maxNodes: Math.max(1, tree.nodes.length) });
  const useful = snapshot.elements.filter(el =>
    isActionableUiElement(el) || el.text.trim() || el.contentDesc.trim() ||
    el.errorText || el.paneTitle || el.heading || !isUiLoadingIndicator(el.class, el.resourceId, el.text));
  const loading = useful.length !== snapshot.elements.length;
  if (!loading && useful.length <= maxNodes) return snapshot;
  const elements = useful.slice(0, maxNodes).map((el, i) => ({ ...el, ref: `e${i + 1}` }));
  if (loading) loadingTrees.add(elements);
  return {
    ...snapshot, elements, elementCount: elements.length, stateHash: computeUiStateHash(elements),
    truncated: snapshot.truncated || useful.length > maxNodes,
  };
}
