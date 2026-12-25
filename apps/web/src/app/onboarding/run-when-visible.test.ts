import { describe, expect, test } from "bun:test";
import { runWhenVisible } from "./run-when-visible";

class Page extends EventTarget {
  constructor(public hidden: boolean) { super(); }
  setHidden(hidden: boolean): void {
    this.hidden = hidden;
    this.dispatchEvent(new Event("visibilitychange"));
  }
}

describe("runWhenVisible", () => {
  test("runs once after the delay while the page is visible", async () => {
    const page = new Page(false);
    let runs = 0;
    runWhenVisible(5, () => { runs += 1; }, page);
    expect(runs).toBe(0);
    await Bun.sleep(30);
    page.setHidden(false);
    expect(runs).toBe(1);
  });

  test("waits for a hidden page to be shown again, then runs once", async () => {
    const page = new Page(true);
    let runs = 0;
    runWhenVisible(5, () => { runs += 1; }, page);
    await Bun.sleep(30);
    expect(runs).toBe(0);
    page.setHidden(false);
    page.setHidden(true);
    page.setHidden(false);
    expect(runs).toBe(1);
  });

  test("does not run early when the page is shown before the delay ends, or after being cancelled", async () => {
    const page = new Page(true);
    let runs = 0;
    const cancelPending = runWhenVisible(10_000, () => { runs += 1; }, page);
    page.setHidden(false);
    cancelPending();
    page.setHidden(true);
    const cancelWaiting = runWhenVisible(5, () => { runs += 1; }, page);
    await Bun.sleep(30);
    cancelWaiting();
    page.setHidden(false);
    expect(runs).toBe(0);
  });
});
