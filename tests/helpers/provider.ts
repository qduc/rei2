import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export type ChatRequest = {
  messages: Array<{
    role: string;
    content: string | null;
    tool_call_id?: string;
    tool_calls?: Array<{
      id: string;
      type: string;
      function: { name: string; arguments: string };
    }>;
  }>;
  model: string;
  tools?: Array<{ type: string; function: { name: string } }>;
  stream?: boolean;
  max_tokens?: number;
  max_completion_tokens?: number;
  reasoning_effort?: string;
};

type ProviderHandler = (
  body: ChatRequest,
  index: number,
  response: ServerResponse,
) => unknown | Promise<unknown>;

export async function provider(handler: ProviderHandler): Promise<{
  url: string;
  requests: ChatRequest[];
  close: () => Promise<void>;
}> {
  const requests: ChatRequest[] = [];
  const sockets = new Set<import("node:net").Socket>();
  let closed = false;

  const server: Server = createServer((request, response) => {
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
      response.writeHead(404).end();
      return;
    }

    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer | string) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    request.on("error", () => response.destroy());
    request.on("end", async () => {
      let body: ChatRequest;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as ChatRequest;
      } catch {
        response.writeHead(400).end();
        return;
      }

      const index = requests.length;
      requests.push(body);
      try {
        const result = await handler(body, index, response);
        if (result !== undefined && !response.destroyed && !response.writableEnded) {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify(result));
        }
      } catch (error) {
        if (!response.destroyed && !response.writableEnded) {
          response.writeHead(500, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: String(error) }));
        }
      }
    });
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${address.port}/v1/chat/completions`,
    requests,
    close: async () => {
      if (closed) return;
      closed = true;
      const stopped = new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
      for (const socket of sockets) socket.destroy();
      await stopped;
    },
  };
}

export function answer(text: string): unknown {
  return {
    id: "chatcmpl-fixture",
    object: "chat.completion",
    created: 0,
    model: "fixture-model",
    choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  };
}

export function call(name: string, input: unknown, id = "call_fixture"): unknown {
  return {
    id: "chatcmpl-fixture",
    object: "chat.completion",
    created: 0,
    model: "fixture-model",
    choices: [{
      index: 0,
      message: {
        role: "assistant",
        content: null,
        tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(input) } }],
      },
      finish_reason: "tool_calls",
    }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  };
}
