import type { HttpClient } from "../core/http";
import type { MediaJob, PollOptions } from "../types/job";
import type { RequestOptions } from "../types/common";
import { normalizeMediaPost } from "../core/normalize";
import { sleep } from "../core/retry";
import { Job, type JobDefaults } from "./jobs";
import { APIError, CurvetError } from "../core/errors";

export interface MediaParamsBase {
  model: string;
  prompt: string;
  [key: string]: unknown;
}

/** Retries of a submit. Safe only because every submit carries an Idempotency-Key. */
const SUBMIT_RETRIES = 2;
/** Fallback wait when the server says the key is in use but sends no Retry-After. */
const IN_USE_WAIT_MS = 2000;

/** A random key; `crypto.randomUUID` where the runtime has it (Node 19+, browsers). */
export function newIdempotencyKey(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (c?.randomUUID) return c.randomUUID();
  let out = "";
  for (let i = 0; i < 32; i++) out += Math.floor(Math.random() * 16).toString(16);
  return `${out.slice(0, 8)}-${out.slice(8, 12)}-${out.slice(12, 16)}-${out.slice(16, 20)}-${out.slice(20)}`;
}

function keyFromHeaders(headers?: Record<string, string>): string | undefined {
  if (!headers) return undefined;
  const name = Object.keys(headers).find((h) => h.toLowerCase() === "idempotency-key");
  return name ? headers[name] : undefined;
}

/**
 * 409 idempotency_key_in_use: an earlier request with this key is still
 * running and has not created its job yet. Waiting and asking again gets that
 * job once it exists.
 */
function inUseWaitMs(e: unknown): number | undefined {
  if (!(e instanceof APIError) || e.status !== 409) return undefined;
  const raw = e.raw as { code?: string; error?: { code?: string } } | undefined;
  const code = raw?.code ?? raw?.error?.code;
  return code === "idempotency_key_in_use" ? IN_USE_WAIT_MS : undefined;
}

/**
 * Generic engine for the async media endpoints (video / audio / 3d). They all
 * enqueue the same server-side job queue, so they share one implementation
 * parameterized by `path` and request param type.
 *
 * `generate()` submits and polls to completion; `submit()` fires without polling.
 */
export class MediaResource<P extends MediaParamsBase> {
  constructor(
    protected client: HttpClient,
    protected defaults: JobDefaults,
    protected path: string,
  ) {}

  /**
   * Submit WITHOUT polling. The media POST long-polls server-side and can block
   * well past a normal request timeout, so its timeout defaults to the poll
   * budget.
   *
   * Every submit carries an `Idempotency-Key` (`options.idempotencyKey`, else a
   * fresh one), so a timed-out or dropped POST is retried safely: the server
   * answers the retry with the job the first attempt started rather than
   * enqueueing — and charging for — another. An error thrown from here carries
   * the key as `err.idempotencyKey` for the same reason.
   */
  async submit(params: P, options?: RequestOptions): Promise<MediaJob> {
    const idempotencyKey =
      options?.idempotencyKey ?? keyFromHeaders(options?.headers) ?? newIdempotencyKey();
    const timeout = options?.timeout ?? this.defaults.pollTimeoutMs;
    const reqOptions: RequestOptions = {
      ...options,
      headers: { ...(options?.headers ?? {}), "Idempotency-Key": idempotencyKey },
      timeout,
      maxRetries: options?.maxRetries ?? SUBMIT_RETRIES,
    };
    const deadline = Date.now() + timeout;

    for (;;) {
      try {
        const body = await this.client.request({
          method: "POST",
          path: this.path,
          body: params,
          options: reqOptions,
        });
        return normalizeMediaPost(body);
      } catch (e) {
        const wait = inUseWaitMs(e);
        if (wait !== undefined && Date.now() + wait < deadline) {
          await sleep(wait, options?.signal);
          continue;
        }
        if (e instanceof CurvetError) e.idempotencyKey = idempotencyKey;
        throw e;
      }
    }
  }

  /**
   * Submit and resolve to the finished media (auto-polls /jobs/:id).
   *
   * A JobTimeoutError means only that this call stopped waiting: the job is
   * still running and billed. Resume it with `jobs.handle(err.jobId).wait()`;
   * calling generate() again starts a second job.
   */
  async generate(params: P, options?: RequestOptions & PollOptions): Promise<MediaJob> {
    const submitted = await this.submit(params, options);
    if (submitted.status === "completed" || submitted.status === "failed") {
      return submitted;
    }
    if (!submitted.jobId) {
      throw new CurvetError("Async job did not return a jobId to poll", {
        raw: submitted.raw,
      });
    }
    const job = new Job(submitted.jobId, this.client, this.defaults);
    return job.wait({
      pollIntervalMs: options?.pollIntervalMs,
      pollTimeoutMs: options?.pollTimeoutMs,
      signal: options?.signal,
      onProgress: options?.onProgress,
    });
  }
}
