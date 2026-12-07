import { z } from "zod";
import type { ProviderPayout } from "@conduit/shared";
import { config } from "../utils/config";

export class ProviderError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly status?: number;

  constructor(
    code: string,
    message: string,
    options: { retryable: boolean; status?: number; cause?: unknown },
  ) {
    super(message, { cause: options.cause });
    this.name = new.target.name;
    this.code = code;
    this.retryable = options.retryable;
    this.status = options.status;
  }
}

export class ProviderTimeoutError extends ProviderError {
  readonly timeoutMs: number;

  constructor(timeoutMs: number, cause?: unknown) {
    super(
      "PROVIDER_TIMEOUT",
      `Provider request timed out after ${timeoutMs}ms`,
      { retryable: true, cause },
    );
    this.timeoutMs = timeoutMs;
  }
}

export class ProviderNetworkError extends ProviderError {
  constructor(message: string, cause?: unknown) {
    super("PROVIDER_NETWORK_ERROR", message, { retryable: true, cause });
  }
}

export class ProviderHttpError extends ProviderError {
  readonly providerCode?: string;

  constructor(
    status: number,
    message: string,
    options: { retryable: boolean; providerCode?: string; cause?: unknown },
  ) {
    super("PROVIDER_HTTP_ERROR", message, {
      retryable: options.retryable,
      status,
      cause: options.cause,
    });
    this.providerCode = options.providerCode;
  }
}

export class ProviderRejectedError extends ProviderHttpError {
  constructor(status: number, message: string, providerCode?: string) {
    super(status, message, { retryable: false, providerCode });
  }
}

export class ProviderUnavailableError extends ProviderHttpError {
  constructor(status: number, message: string, providerCode?: string) {
    super(status, message, { retryable: true, providerCode });
  }
}

export class ProviderInvalidResponseError extends ProviderError {
  constructor(message: string, cause?: unknown) {
    super("PROVIDER_INVALID_RESPONSE", message, { retryable: false, cause });
  }
}

const providerPayoutSchema = z.object({
  id: z.string(),
  reference: z.string(),
  amount: z.string(),
  currency: z.string(),
  destination: z.record(z.string(), z.unknown()),
  status: z.enum(["processing", "paid", "failed"]),
  failure_code: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
});

const providerPayoutListSchema = z.object({
  data: z.array(providerPayoutSchema),
});

const providerErrorBodySchema = z.object({
  error: z.object({
    code: z.string().optional(),
    message: z.string().optional(),
  }),
});

export type CreateProviderPayoutInput = {
  idempotencyKey: string;
  reference: string;
  amount: string;
  currency: string;
  destination: Record<string, unknown>;
};

export type ProviderClientOptions = {
  baseUrl?: string;
  apiKey?: string;
  timeoutMs?: number;
};

export function createProviderClient(opts: ProviderClientOptions = {}) {
  const baseUrl = (opts.baseUrl ?? config.PROVIDER_URL).replace(/\/+$/, "");
  const apiKey = opts.apiKey ?? config.PROVIDER_API_KEY;
  const defaultTimeoutMs = opts.timeoutMs ?? config.PROVIDER_TIMEOUT_MS;

  async function requestJson<T>(
    path: string,
    schema: z.ZodType<T>,
    init: {
      method: "GET" | "POST";
      headers?: Record<string, string>;
      body?: unknown;
      timeoutMs?: number;
    },
  ): Promise<T> {
    const timeoutMs = init.timeoutMs ?? defaultTimeoutMs;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${apiKey}`,
      ...init.headers,
    };

    if (init.body !== undefined) {
      headers["Content-Type"] = "application/json";
    }

    let res: Response;
    try {
      res = await fetch(`${baseUrl}${path}`, {
        method: init.method,
        headers,
        body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      if (
        err instanceof Error &&
        (err.name === "TimeoutError" || err.name === "AbortError")
      ) {
        throw new ProviderTimeoutError(timeoutMs, err);
      }
      throw new ProviderNetworkError(
        err instanceof Error ? err.message : "Provider network request failed",
        err,
      );
    }

    const rawText = await res.text();
    let json: unknown = undefined;
    if (rawText.length > 0) {
      try {
        json = JSON.parse(rawText);
      } catch (err) {
        if (res.ok) {
          throw new ProviderInvalidResponseError(
            "Provider returned invalid JSON",
            err,
          );
        }
      }
    }

    if (!res.ok) {
      const parsedErr = providerErrorBodySchema.safeParse(json);
      const providerCode = parsedErr.success
        ? parsedErr.data.error.code
        : undefined;
      const message =
        (parsedErr.success ? parsedErr.data.error.message : undefined) ??
        `Provider returned HTTP ${res.status}`;

      if (res.status >= 500 || res.status === 429) {
        throw new ProviderUnavailableError(res.status, message, providerCode);
      }
      throw new ProviderRejectedError(res.status, message, providerCode);
    }

    const parsed = schema.safeParse(json);
    if (!parsed.success) {
      throw new ProviderInvalidResponseError(
        "Provider response did not match expected schema",
        parsed.error,
      );
    }

    return parsed.data;
  }

  return {
    createPayout(
      input: CreateProviderPayoutInput,
      timeoutMs?: number,
    ): Promise<ProviderPayout> {
      return requestJson("/v1/payouts", providerPayoutSchema, {
        method: "POST",
        headers: { "Idempotency-Key": input.idempotencyKey },
        body: {
          reference: input.reference,
          amount: input.amount,
          currency: input.currency,
          destination: input.destination,
        },
        timeoutMs,
      });
    },

    getPayout(
      providerPayoutId: string,
      timeoutMs?: number,
    ): Promise<ProviderPayout> {
      return requestJson(
        `/v1/payouts/${encodeURIComponent(providerPayoutId)}`,
        providerPayoutSchema,
        { method: "GET", timeoutMs },
      );
    },

    async findPayoutByReference(
      reference: string,
      timeoutMs?: number,
    ): Promise<ProviderPayout | undefined> {
      const res = await requestJson(
        `/v1/payouts?reference=${encodeURIComponent(reference)}`,
        providerPayoutListSchema,
        { method: "GET", timeoutMs },
      );
      return res.data[0];
    },
  };
}

export type ProviderClient = ReturnType<typeof createProviderClient>;

export const providerClient = createProviderClient();
