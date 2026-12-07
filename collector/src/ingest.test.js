import test from "node:test";
import assert from "node:assert/strict";
import { validateIngestAcknowledgement } from "./ingest.js";

test("accepts a complete acknowledgement including duplicate events", () => {
  assert.deepEqual(
    validateIngestAcknowledgement({ ok: true, received: 4, inserted: 3, duplicates: 1 }, 4),
    { received: 4, inserted: 3, duplicates: 1 }
  );
});

test("accepts a batch consisting entirely of previously inserted events", () => {
  assert.deepEqual(
    validateIngestAcknowledgement({ ok: true, received: 2, inserted: 0, duplicates: 2 }, 2),
    { received: 2, inserted: 0, duplicates: 2 }
  );
});

test("rejects a response that does not explicitly confirm success", () => {
  assert.throws(() => validateIngestAcknowledgement({ error: "failed" }, 1));
  assert.throws(() => validateIngestAcknowledgement({ ok: false, received: 1, inserted: 0, duplicates: 1 }, 1));
});

test("rejects partial or inconsistent acknowledgement counts", () => {
  assert.throws(() => validateIngestAcknowledgement({ ok: true, received: 1, inserted: 1, duplicates: 0 }, 2));
  assert.throws(() => validateIngestAcknowledgement({ ok: true, received: 2, inserted: 1, duplicates: 0 }, 2));
  assert.throws(() => validateIngestAcknowledgement({ ok: true, received: 2, inserted: 3, duplicates: 0 }, 2));
  assert.throws(() => validateIngestAcknowledgement({ ok: true, received: "2", inserted: 1, duplicates: 1 }, 2));
});
