/**
 * A local fake of the Messages API for the contract tests (AC-19). It serves scripted `POST /v1/messages` responses on
 * 127.0.0.1 and records every request body and header set. Nothing here talks to the network beyond localhost.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";

export interface RecordedRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  /** parsed JSON body (undefined when the body was not JSON) */
  body: any;
  rawBody: string;
}

export interface ScriptedResponse {
  status?: number;
  body: unknown;
}
export type ScriptEntry = ScriptedResponse | ((request: RecordedRequest, index: number) => ScriptedResponse);

export interface FakeAnthropic {
  /** pass as `baseURL` (no trailing slash) */
  baseURL: string;
  requests: RecordedRequest[];
  close(): Promise<void>;
}

/** Starts the fake on port 0. Entry i answers request i; an exhausted script answers 500 so a test fails loudly. */
export async function startFakeAnthropic(script: ScriptEntry[]): Promise<FakeAnthropic> {
  const requests: RecordedRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      let body: unknown;
      try {
        body = JSON.parse(rawBody);
      } catch {
        body = undefined;
      }
      const recorded: RecordedRequest = {
        method: req.method ?? "",
        url: req.url ?? "",
        headers: req.headers,
        body,
        rawBody,
      };
      const index = requests.length;
      requests.push(recorded);
      const entry = script[index];
      let response: ScriptedResponse;
      if (!entry) {
        response = {
          status: 500,
          body: { type: "error", error: { type: "api_error", message: "fake server: script exhausted" } },
        };
      } else {
        response = typeof entry === "function" ? entry(recorded, index) : entry;
      }
      const payload = JSON.stringify(response.body);
      res.writeHead(response.status ?? 200, {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(payload),
      });
      res.end(payload);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseURL: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

// ---- response builders -------------------------------------------------------------------------

export interface FakeUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_creation_input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
}

export function textBlock(text: string): Record<string, unknown> {
  return { type: "text", text, citations: null };
}

export function toolUseBlock(id: string, name: string, input: unknown): Record<string, unknown> {
  return { type: "tool_use", id, name, input, caller: { type: "direct" } };
}

export function thinkingBlock(thinking: string, signature: string): Record<string, unknown> {
  return { type: "thinking", thinking, signature };
}

export function redactedThinkingBlock(data: string): Record<string, unknown> {
  return { type: "redacted_thinking", data };
}

export interface MessageOptions {
  content: Record<string, unknown>[];
  stopReason: string;
  usage?: FakeUsage;
  stopDetails?: { type?: string; category: string | null; explanation?: string | null } | null;
  model?: string;
}

/** A complete Message object as the API returns it. */
export function messageResponse(options: MessageOptions): ScriptedResponse {
  const usage = options.usage ?? {};
  return {
    body: {
      id: "msg_fake_0001",
      type: "message",
      role: "assistant",
      model: options.model ?? "claude-opus-5-6",
      content: options.content,
      stop_reason: options.stopReason,
      stop_sequence: null,
      stop_details: options.stopDetails ?? null,
      usage: {
        input_tokens: usage.input_tokens ?? 10,
        output_tokens: usage.output_tokens ?? 5,
        cache_creation_input_tokens: usage.cache_creation_input_tokens ?? null,
        cache_read_input_tokens: usage.cache_read_input_tokens ?? null,
        cache_creation: null,
        inference_geo: null,
        output_tokens_details: null,
        server_tool_use: null,
        service_tier: null,
      },
    },
  };
}
