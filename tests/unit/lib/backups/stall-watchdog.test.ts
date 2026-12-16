// A hung archive stream has to fail on its own, or it holds its backup slot until a restart.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ArchiveStalledError, createStallWatchdog } from "@/lib/backups/stall-watchdog";

describe("createStallWatchdog", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("trips when nothing is ever written", () => {
    const onStall = vi.fn();
    createStallWatchdog(1000, onStall);
    vi.advanceTimersByTime(999);
    expect(onStall).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onStall).toHaveBeenCalledOnce();
    expect(onStall.mock.calls[0][0]).toBeInstanceOf(ArchiveStalledError);
  });

  it("keeps waiting while chunks pass, and passes them through", async () => {
    const onStall = vi.fn();
    const stage = createStallWatchdog(1000, onStall);
    const seen: string[] = [];
    stage.on("data", (c) => seen.push(String(c)));

    for (const part of ["a", "b", "c"]) {
      vi.advanceTimersByTime(800);
      stage.write(part);
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(onStall).not.toHaveBeenCalled();
    expect(seen.join("")).toBe("abc");

    vi.advanceTimersByTime(1000);
    expect(onStall).toHaveBeenCalledOnce();
  });

  it("trips once, not again", () => {
    const onStall = vi.fn();
    createStallWatchdog(1000, onStall);
    vi.advanceTimersByTime(5000);
    expect(onStall).toHaveBeenCalledOnce();
  });

  it("does nothing after stop", () => {
    const onStall = vi.fn();
    const stage = createStallWatchdog(1000, onStall);
    stage.stop();
    vi.advanceTimersByTime(5000);
    expect(onStall).not.toHaveBeenCalled();
  });
});
