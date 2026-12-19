import { describe, it, expect, vi } from "vitest";
import { ConnectionError, Curvet, JobFailedError, JobTimeoutError } from "../src";
import { mockFetch } from "./helpers";

describe("video.generate (async auto-poll)", () => {
  it("returns immediately on a fast 200 (no polling)", async () => {
    const fetch = mockFetch(() => ({
      status: 200,
      body: { success: true, videoUrl: "https://cdn/fast.mp4", metadata: { jobId: "j" } },
    }));
    const curvet = new Curvet({ appKey: "k", fetch });
    const res = await curvet.video.generate({ model: "wan-2.2", prompt: "x" });
    expect(res.status).toBe("completed");
    expect(res.mediaUrl).toBe("https://cdn/fast.mp4");
    // one POST, zero /jobs polls
    expect(fetch.calls.filter((c) => c.url.includes("/jobs/")).length).toBe(0);
  });

  it("submits then polls processing -> completed, reporting progress", async () => {
    let polls = 0;
    const fetch = mockFetch((url) => {
      if (url.endsWith("/video")) return { status: 202, body: { success: true, jobId: "job_x" } };
      polls++;
      if (polls < 2) {
        return { status: 200, body: { success: true, jobId: "job_x", status: "processing", progress: 40 } };
      }
      return {
        status: 200,
        body: { success: true, jobId: "job_x", status: "completed", progress: 100, output: { mediaUrl: "https://cdn/done.mp4" } },
      };
    });
    const curvet = new Curvet({ appKey: "k", fetch, defaultPollIntervalMs: 1, defaultPollTimeoutMs: 5000 });
    const progress: number[] = [];
    const res = await curvet.video.generate(
      { model: "wan-2.2", prompt: "x" },
      { onProgress: (p) => progress.push(p) },
    );
    expect(res.status).toBe("completed");
    expect(res.mediaUrl).toBe("https://cdn/done.mp4");
    expect(progress).toContain(100);
  });

  it("throws JobFailedError when the job fails", async () => {
    const fetch = mockFetch((url) => {
      if (url.endsWith("/video")) return { status: 202, body: { success: true, jobId: "job_f" } };
      return { status: 200, body: { success: true, jobId: "job_f", status: "failed", error: "upstream boom" } };
    });
    const curvet = new Curvet({ appKey: "k", fetch, defaultPollIntervalMs: 1 });
    const err = await curvet.video.generate({ model: "wan-2.2", prompt: "x" }).catch((e) => e);
    expect(err).toBeInstanceOf(JobFailedError);
    expect(err.jobId).toBe("job_f");
    expect(err.message).toContain("upstream boom");
  });

  it("throws JobTimeoutError (carrying jobId) when it never completes", async () => {
    const fetch = mockFetch((url) => {
      if (url.endsWith("/video")) return { status: 202, body: { success: true, jobId: "job_t" } };
      return { status: 200, body: { success: true, jobId: "job_t", status: "processing", progress: 10 } };
    });
    const curvet = new Curvet({ appKey: "k", fetch, defaultPollIntervalMs: 1, defaultPollTimeoutMs: 15 });
    const err = await curvet.video.generate({ model: "wan-2.2", prompt: "x" }).catch((e) => e);
    expect(err).toBeInstanceOf(JobTimeoutError);
    expect(err.jobId).toBe("job_t");
    // The message tells the caller how to resume instead of resubmitting.
    expect(err.message).toContain('jobs.handle("job_t").wait()');
  });

  it("resumes a timed-out job via jobs.handle(jobId) without resubmitting", async () => {
    let polls = 0;
    const fetch = mockFetch((url) => {
      if (url.endsWith("/video")) return { status: 202, body: { success: true, jobId: "job_r" } };
      polls++;
      const done = polls > 3;
      return {
        status: 200,
        body: done
          ? { success: true, jobId: "job_r", status: "completed", output: { mediaUrl: "https://cdn/r.mp4" } }
          : { success: true, jobId: "job_r", status: "processing", progress: 10 },
      };
    });
    const curvet = new Curvet({ appKey: "k", fetch, defaultPollIntervalMs: 1 });
    const err = await curvet.video
      .generate({ model: "wan-2.2", prompt: "x" }, { pollTimeoutMs: 1 })
      .catch((e) => e);
    expect(err).toBeInstanceOf(JobTimeoutError);
    const job = await curvet.jobs.handle(err.jobId).wait({ pollTimeoutMs: 5000 });
    expect(job.mediaUrl).toBe("https://cdn/r.mp4");
    expect(fetch.calls.filter((c) => c.url.endsWith("/video"))).toHaveLength(1);
  });

  it("submit() does not poll", async () => {
    const fetch = mockFetch(() => ({ status: 202, body: { success: true, jobId: "job_s" } }));
    const curvet = new Curvet({ appKey: "k", fetch });
    const job = await curvet.video.submit({ model: "wan-2.2", prompt: "x" });
    expect(job.status).toBe("processing");
    expect(job.jobId).toBe("job_s");
    expect(fetch.calls.length).toBe(1);
  });
});

describe("media submit idempotency", () => {
  const keyOf = (call: { init: any }) => call.init.headers["Idempotency-Key"];

  it("sends an Idempotency-Key on every submit, fresh per call", async () => {
    const fetch = mockFetch(() => ({ status: 202, body: { success: true, jobId: "j" } }));
    const curvet = new Curvet({ appKey: "k", fetch });
    await curvet.video.submit({ model: "wan-2.2", prompt: "x" });
    await curvet.audio.submit({ model: "lyria-3.5", prompt: "x" });
    const [a, b] = fetch.calls.map(keyOf);
    expect(a).toMatch(/^[0-9a-f-]{36}$/);
    expect(b).toMatch(/^[0-9a-f-]{36}$/);
    expect(a).not.toBe(b);
  });

  it("uses the caller's key when given", async () => {
    const fetch = mockFetch(() => ({ status: 202, body: { success: true, jobId: "j" } }));
    const curvet = new Curvet({ appKey: "k", fetch });
    await curvet.threeD.submit({ model: "trip-3d", prompt: "x" }, { idempotencyKey: "task-42" });
    expect(keyOf(fetch.calls[0])).toBe("task-42");
  });

  // The double-billing case: the first POST's answer is lost, the retry must
  // reuse the key so the server hands back the same job instead of a new one.
  it("retries a failed submit with the SAME key", async () => {
    let n = 0;
    const fetch = mockFetch(() => {
      n++;
      if (n === 1) throw new TypeError("socket hang up");
      return { status: 202, body: { success: true, jobId: "job_same" } };
    });
    const curvet = new Curvet({ appKey: "k", fetch });
    const job = await curvet.video.submit({ model: "wan-2.2", prompt: "x" });
    expect(job.jobId).toBe("job_same");
    expect(fetch.calls).toHaveLength(2);
    expect(keyOf(fetch.calls[0])).toBe(keyOf(fetch.calls[1]));
  });

  it("waits out 409 idempotency_key_in_use and returns the job", async () => {
    let n = 0;
    const fetch = mockFetch(() => {
      n++;
      if (n === 1) {
        return {
          status: 409,
          body: { success: false, error: "in use", code: "idempotency_key_in_use" },
          headers: { "retry-after": "2" },
        };
      }
      return { status: 202, body: { success: true, jobId: "job_once" } };
    });
    vi.useFakeTimers();
    try {
      const curvet = new Curvet({ appKey: "k", fetch });
      const p = curvet.video.submit({ model: "wan-2.2", prompt: "x" });
      await vi.advanceTimersByTimeAsync(2500);
      expect((await p).jobId).toBe("job_once");
    } finally {
      vi.useRealTimers();
    }
  });

  it("puts the key on the error so the caller can recover the job", async () => {
    const fetch = mockFetch(() => {
      throw new TypeError("network down");
    });
    const curvet = new Curvet({ appKey: "k", fetch, maxRetries: 0 });
    const err = await curvet.video
      .submit({ model: "wan-2.2", prompt: "x" }, { maxRetries: 0, idempotencyKey: "k1" })
      .catch((e) => e);
    expect(err).toBeInstanceOf(ConnectionError);
    expect(err.idempotencyKey).toBe("k1");
  });
});
