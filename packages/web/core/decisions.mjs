import { announce, projPath, send, toast, ui } from "./context.mjs";
import { t as tr } from "./i18n.mjs";
import { refreshState } from "./runtime.mjs";

// Capture the displayed revision once. Undo must never read a newer revision from ui.state.
export function decisionChange(proj, item, field, next, { silentConflict = false } = {}) {
  const reels = field === "status";
  const url = projPath(proj, `/${reels ? "reels" : "texts"}/${encodeURIComponent(item.id)}`);
  const previous = item[field] ?? (reels ? "draft" : "pending");
  const expectedRound = item.round;
  const expectedHash = item.contentHash;
  if (!expectedHash || !expectedRound) throw new Error(tr("staleContent"));

  async function patch(value, expectedDecision, rollback, { silent = false } = {}) {
    try {
      return await send(url, "PATCH", { [field]: value, expectedRound, expectedHash, expectedDecision });
    } catch (err) {
      rollback?.();
      if (err.status !== 409) throw err;
      if (silent) {
        await refreshState(null, { force: !ui.recording });
        return null;
      }
      const message = tr("staleContent");
      toast(message);
      announce(message, { immediate: true });
      await refreshState(null, { force: true });
      return null;
    }
  }
  return {
    apply: rollback => patch(next, previous, rollback, { silent: silentConflict }),
    undo: () => patch(previous, next),
  };
}
