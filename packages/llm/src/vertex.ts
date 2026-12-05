import {
  ConfigError,
  RateLimitError,
  RiskFlagSchema,
  TimeoutError,
  UpstreamError,
  ValidationError,
  type RiskFlag,
} from "@seller-pulse/core";
import { createLogger, type Logger } from "@seller-pulse/observability";
import { GoogleAuth } from "google-auth-library";
import { z } from "zod";
import { DEFAULT_VERTEX_LOCATION, DEFAULT_VERTEX_MODEL, estimateVertexCostUsd } from "./pricing.js";
import { buildDraftPrompt, type DraftPromptInput } from "./prompt.js";
import { detectRiskFlags } from "./risk-flags.js";
import { ScrubBlockedError } from "./scrubber.js";

export const DEFAULT_VERTEX_TIMEOUT_MS = 60_000;

const LlmDraftJsonSchema = z.object({
  draft_text: z.string().min(1).max(2000),
  risk_flags: z.array(RiskFlagSchema).optional().default([]),
});

const VertexResponseSchema = z.object({
  candidates: z
    .array(
      z.object({
        content: z
          .object({
            parts: z.array(z.object({ text: z.string().optional() })).default([]),
          })
          .optional(),
      }),
    )
    .default([]),
  usageMetadata: z
    .object({
      promptTokenCount: z.number().int().nonnegative().optional(),
      candidatesTokenCount: z.number().int().nonnegative().optional(),
      thoughtsTokenCount: z.number().int().nonnegative().optional(),
    })
    .optional(),
});

export interface DraftGenerationResult {
  draftText: string;
  riskFlags: RiskFlag[];
  model: string;
  promptVersion: string;
  tokensIn: number;
  tokensOut: number;
  estCostUsd: number;
}

export interface VertexGeminiClientOptions {
  projectId?: string;
  location?: string;
  model?: string;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
  getAccessToken?: () => Promise<string>;
  logger?: Logger;
  now?: () => Date;
}

export class VertexGeminiClient {
  readonly projectId: string;
  readonly location: string;
  readonly model: string;
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;
  private readonly getAccessTokenFn: () => Promise<string>;
  private readonly logger: Logger;
  private readonly now: () => Date;

  constructor(options: VertexGeminiClientOptions = {}) {
    const projectId = options.projectId ?? process.env["GCP_PROJECT"];
    if (!projectId) {
      throw new ConfigError("GCP_PROJECT is required for VertexGeminiClient");
    }

    const location = options.location ?? process.env["VERTEX_LOCATION"] ?? DEFAULT_VERTEX_LOCATION;
    if (location === "global") {
      throw new ConfigError("Vertex global endpoint is forbidden (SPEC.md section 3.4)");
    }

    this.projectId = projectId;
    this.location = location;
    this.model = options.model ?? process.env["VERTEX_MODEL"] ?? DEFAULT_VERTEX_MODEL;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_VERTEX_TIMEOUT_MS;
    this.fetchFn = options.fetchFn ?? fetch;
    this.logger = options.logger ?? createLogger({ service: "sp-llm" });
    this.now = options.now ?? (() => new Date());

    if (options.getAccessToken) {
      this.getAccessTokenFn = options.getAccessToken;
    } else {
      const auth = new GoogleAuth({
        scopes: ["https://www.googleapis.com/auth/cloud-platform"],
      });
      this.getAccessTokenFn = async () => {
        const client = await auth.getClient();
        const token = await client.getAccessToken();
        if (!token.token) {
          throw new ConfigError("Failed to obtain Google Cloud ADC access token");
        }
        return token.token;
      };
    }
  }

  async generateDraft(
    input: DraftPromptInput,
    meta: { tenantHash?: string } = {},
  ): Promise<DraftGenerationResult> {
    const built = buildDraftPrompt(input);
    const url = `https://${this.location}-aiplatform.googleapis.com/v1/projects/${this.projectId}/locations/${this.location}/publishers/google/models/${this.model}:generateContent`;

    const startedAt = Date.now();
    const accessToken = await this.getAccessTokenFn();

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    let res: Response;
    try {
      res = await this.fetchFn(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          systemInstruction: {
            parts: [{ text: built.systemInstruction }],
          },
          contents: [
            {
              role: "user",
              parts: [{ text: built.userPrompt }],
            },
          ],
          generationConfig: {
            responseMimeType: "application/json",
            temperature: 0.2,
          },
        }),
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      if (err instanceof Error && err.name === "AbortError") {
        throw new TimeoutError("Vertex Gemini request timed out", { cause: err });
      }
      throw new UpstreamError("Vertex Gemini network failure", { retryable: true, cause: err });
    } finally {
      clearTimeout(timer);
    }

    if (res.status === 429) {
      this.logger.warn(
        {
          tenant_hash: meta.tenantHash,
          duration_ms: Date.now() - startedAt,
          status: 429,
        },
        "Vertex Gemini rate limited",
      );
      throw new RateLimitError("Vertex Gemini rate limit exceeded", { httpStatus: 429 });
    }

    if (!res.ok) {
      this.logger.warn(
        {
          tenant_hash: meta.tenantHash,
          duration_ms: Date.now() - startedAt,
          status: res.status,
        },
        `Vertex Gemini HTTP ${res.status}`,
      );
      throw new UpstreamError(`Vertex Gemini HTTP ${res.status}`, {
        retryable: res.status >= 500,
        httpStatus: res.status,
      });
    }

    const rawBody: unknown = await res.json();
    const parsedEnvelope = VertexResponseSchema.safeParse(rawBody);
    if (!parsedEnvelope.success) {
      throw new ValidationError("Vertex Gemini envelope failed schema validation", {
        cause: parsedEnvelope.error,
      });
    }

    const rawText = parsedEnvelope.data.candidates[0]?.content?.parts
      .map((p) => p.text ?? "")
      .join("")
      .trim();

    if (!rawText) {
      throw new ValidationError("Vertex Gemini returned empty candidate text");
    }

    let parsedDraftJson: unknown;
    try {
      parsedDraftJson = JSON.parse(rawText);
    } catch (err) {
      throw new ValidationError("Vertex Gemini response text was not valid JSON", { cause: err });
    }

    const draftObj = LlmDraftJsonSchema.safeParse(parsedDraftJson);
    if (!draftObj.success) {
      throw new ValidationError("Vertex Gemini draft JSON failed schema validation", {
        cause: draftObj.error,
      });
    }

    const tokensIn = parsedEnvelope.data.usageMetadata?.promptTokenCount ?? 0;
    const tokensOut =
      (parsedEnvelope.data.usageMetadata?.candidatesTokenCount ?? 0) +
      (parsedEnvelope.data.usageMetadata?.thoughtsTokenCount ?? 0);

    const estCostUsd = estimateVertexCostUsd({
      model: this.model,
      tokensIn,
      tokensOut,
      at: this.now(),
    });

    const mergedFlags = detectRiskFlags(built.scrubbedBodyText, draftObj.data.risk_flags);

    this.logger.info(
      {
        tenant_hash: meta.tenantHash,
        duration_ms: Date.now() - startedAt,
        status: "ok",
        tokens_in: tokensIn,
        tokens_out: tokensOut,
      },
      "Vertex Gemini draft generated",
    );

    return {
      draftText: draftObj.data.draft_text.trim(),
      riskFlags: mergedFlags,
      model: this.model,
      promptVersion: built.promptVersion,
      tokensIn,
      tokensOut,
      estCostUsd,
    };
  }
}

export interface ReplyDrafter {
  generateDraft(
    input: DraftPromptInput,
    meta?: { tenantHash?: string },
  ): Promise<DraftGenerationResult>;
}

/**
 * Retries Vertex drafting up to 3 attempts total before giving up (SPEC.md 3.4 rule 5).
 * Never retries ScrubBlockedError, RateLimitError, or ConfigError.
 */
export async function generateDraftWithThreeAttemptLimit(
  drafter: ReplyDrafter,
  input: DraftPromptInput,
  options: {
    tenantHash?: string;
    maxAttempts?: number;
    sleepMs?: (ms: number) => Promise<void>;
  } = {},
): Promise<DraftGenerationResult> {
  const maxAttempts = options.maxAttempts ?? 3;
  const sleepMs = options.sleepMs ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  let lastError: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await drafter.generateDraft(input, { tenantHash: options.tenantHash });
    } catch (err) {
      lastError = err;
      if (
        err instanceof ScrubBlockedError ||
        err instanceof RateLimitError ||
        err instanceof ConfigError
      ) {
        throw err;
      }
      if (attempt < maxAttempts) {
        await sleepMs(200 * attempt);
      }
    }
  }

  throw lastError;
}
