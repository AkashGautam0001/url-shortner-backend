import { afterEach, describe, expect, it, vi } from "vitest";
import { startRescanJob, type RescanJob } from "../../src/jobs/rescan.job.js";

describe("startRescanJob", () => {
  let job: RescanJob | undefined;

  afterEach(async () => {
    await job?.stop();
    vi.useRealTimers();
  });

  const setup = (lockResult = true) => {
    const rescan = vi.fn().mockResolvedValue({ scanned: 1, blocked: 0 });
    const acquireLock = vi.fn().mockResolvedValue(lockResult);
    job = startRescanJob({ moderation: { rescan }, intervalMs: 60_000, acquireLock });
    return { rescan, acquireLock };
  };

  it("scans only when this instance wins the lock, held for almost the whole interval", async () => {
    const { rescan, acquireLock } = setup(true);
    await job!.tick();
    expect(acquireLock).toHaveBeenCalledWith("lock:rescan", 59_000);
    expect(rescan).toHaveBeenCalledTimes(1);
  });

  it("skips the tick when another instance holds the lock", async () => {
    const { rescan } = setup(false);
    await job!.tick();
    expect(rescan).not.toHaveBeenCalled();
  });

  it("survives a failing scan (logged, not thrown)", async () => {
    const { rescan } = setup(true);
    rescan.mockRejectedValueOnce(new Error("mongo down"));
    await expect(job!.tick()).resolves.toBeUndefined();
    await job!.tick();
    expect(rescan).toHaveBeenCalledTimes(2);
  });

  it("does not overlap ticks on the same instance", async () => {
    const { rescan } = setup(true);
    let finish!: () => void;
    rescan.mockImplementationOnce(
      () => new Promise((resolve) => (finish = () => resolve({ scanned: 0, blocked: 0 }))),
    );

    const first = job!.tick();
    await vi.waitFor(() => expect(rescan).toHaveBeenCalledTimes(1));
    await job!.tick(); // returns immediately: previous tick still running
    finish();
    await first;

    expect(rescan).toHaveBeenCalledTimes(1);
  });

  it("runs on the interval and stops cleanly", async () => {
    vi.useFakeTimers();
    const { rescan } = setup(true);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(rescan).toHaveBeenCalledTimes(1);

    await job!.stop();
    await vi.advanceTimersByTimeAsync(180_000);
    expect(rescan).toHaveBeenCalledTimes(1);
  });
});
