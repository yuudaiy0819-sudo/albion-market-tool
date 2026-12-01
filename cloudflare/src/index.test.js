import test from "node:test";
import assert from "node:assert/strict";
import worker from "./index.js";

const TOKEN = "test-ingest-token";
const VALID_ID = "9f1c2a70-6c43-4e10-9d7a-1a4b5c6d7e80";

function createEnv() {
  const calls = { batches: 0, statements: [] };
  const DB = {
    prepare(sql) {
      return {
        bind(...values) {
          const statement = { sql, values };
          calls.statements.push(statement);
          return statement;
        }
      };
    },
    async batch(statements) {
      calls.batches++;
      return statements.map(() => ({ meta: { changes: 1 } }));
    }
  };
  return { env: { DB, MARKET_INGEST_TOKEN: TOKEN }, calls };
}

function validOrder(overrides = {}) {
  return {
    event_id: VALID_ID,
    subject: "marketorders.deduped",
    received_at: "2026-12-01T05:00:00.000Z",
    payload: {
      Id: 123,
      ItemTypeId: "T4_BAG",
      LocationId: 3008,
      QualityLevel: 1,
      EnchantmentLevel: 2,
      UnitPriceSilver: 12000,
      Amount: 4,
      AuctionType: "offer"
    },
    ...overrides
  };
}

async function postEvents(events, env, rawBody) {
  const request = new Request("https://worker.test/internal/market-feed/batch", {
    method: "POST",
    headers: {
      authorization: `Bearer ${TOKEN}`,
      "content-type": "application/json"
    },
    body: rawBody ?? JSON.stringify({ events })
  });
  return worker.fetch(request, env);
}

test("accepts a valid market-order event and writes it once", async () => {
  const { env, calls } = createEnv();
  const response = await postEvents([validOrder()], env);
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.inserted, 1);
  assert.equal(calls.batches, 1);
  assert.equal(calls.statements.length, 1);
});

test("rejects unsafe order IDs before writing any event in the batch", async () => {
  const { env, calls } = createEnv();
  const malformed = validOrder({
    payload: { ...validOrder().payload, Id: Number.MAX_SAFE_INTEGER + 1 }
  });
  const response = await postEvents([validOrder(), malformed], env);
  assert.equal(response.status, 400);
  assert.equal(calls.batches, 0);
});

test("rejects empty required numeric values instead of coercing them to zero", async () => {
  const { env, calls } = createEnv();
  const malformed = validOrder({
    payload: { ...validOrder().payload, Amount: "" }
  });
  const response = await postEvents([malformed], env);
  assert.equal(response.status, 400);
  assert.equal(calls.batches, 0);
});

test("rejects invalid history points before writing", async () => {
  const { env, calls } = createEnv();
  const history = {
    event_id: VALID_ID,
    subject: "markethistories.deduped",
    received_at: "2026-12-01T05:00:00.000Z",
    payload: {
      AlbionId: 123,
      LocationId: "3008",
      QualityLevel: 1,
      Timescale: 0,
      MarketHistories: [
        { ItemAmount: 4, SilverAmount: 5000, Timestamp: 638181504000000000 },
        { ItemAmount: null, SilverAmount: 5000, Timestamp: 638181504000000001 }
      ]
    }
  };
  const response = await postEvents([history], env);
  assert.equal(response.status, 400);
  assert.equal(calls.batches, 0);
});

test("rejects invalid collector receive timestamps", async () => {
  const { env, calls } = createEnv();
  const response = await postEvents([validOrder({ received_at: "not-a-date" })], env);
  assert.equal(response.status, 400);
  assert.equal(calls.batches, 0);
});

test("measures the request limit in UTF-8 bytes", async () => {
  const { env, calls } = createEnv();
  const rawBody = JSON.stringify({ events: [validOrder({ padding: "😀".repeat(260000) })] });
  assert.ok(rawBody.length < 1000000, "test body should be under one million UTF-16 code units");
  const response = await postEvents([], env, rawBody);
  assert.equal(response.status, 413);
  assert.equal(calls.batches, 0);
});

test("rejects requests when the D1 binding is missing", async () => {
  const response = await postEvents([validOrder()], { MARKET_INGEST_TOKEN: TOKEN });
  assert.equal(response.status, 503);
});
