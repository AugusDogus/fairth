type VisibilitySource = Pick<EventTarget, "addEventListener" | "removeEventListener"> & Readonly<{ hidden: boolean }>;

/** Calls `run` once after `delayMs`, or when the page is next shown if it is hidden by then. Returns a cancel function. */
export function runWhenVisible(delayMs: number, run: () => void, page: VisibilitySource = document): () => void {
  function runIfVisible(): void {
    if (page.hidden) return;
    page.removeEventListener("visibilitychange", runIfVisible);
    run();
  }
  const timeout = setTimeout(() => {
    page.addEventListener("visibilitychange", runIfVisible);
    runIfVisible();
  }, delayMs);
  return () => {
    clearTimeout(timeout);
    page.removeEventListener("visibilitychange", runIfVisible);
  };
}
