import assert from "node:assert/strict";
import test from "node:test";
import { answer, call, provider } from "./helpers/provider.ts";

test("provider serves queued responses and closes a stalled request", async () => {
  const received = Promise.withResolvers<void>();
  const fixture = await provider((_body, index) => {
    if (index === 0) return answer("hello");
    if (index === 1) return call("lookup", { key: "value" }, "call_2");
    received.resolve();
    return new Promise<never>(() => {});
  });

  try {
    const first = await fetch(fixture.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "fixture", messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(first.status, 200);
    const firstBody = await first.json() as { choices: Array<{ message: { content: string } }> };
    assert.equal(firstBody.choices[0]?.message.content, "hello");

    const second = await fetch(fixture.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "fixture", messages: [] }),
    });
    assert.equal(second.status, 200);
    const secondBody = await second.json() as {
      choices: Array<{ finish_reason: string; message: { tool_calls: Array<{ id: string; function: { arguments: string } }> } }>;
    };
    assert.equal(secondBody.choices[0]?.finish_reason, "tool_calls");
    assert.equal(secondBody.choices[0]?.message.tool_calls[0]?.id, "call_2");
    assert.deepEqual(JSON.parse(secondBody.choices[0]!.message.tool_calls[0]!.function.arguments), { key: "value" });

    const stalled = fetch(fixture.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "fixture", messages: [] }),
    });
    await Promise.race([received.promise, stalled.then(() => assert.fail('Expected a stalled request'))]);
    const rejected = assert.rejects(stalled);
    await fixture.close();
    await rejected;
    assert.equal(fixture.requests.length, 3);
  } finally {
    await fixture.close();
  }
});
