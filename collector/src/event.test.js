import test from "node:test";
import assert from "node:assert/strict";
import { ensureEventId, withEventId } from "./event.js";

const legacyEvent = { event_type: "market_order", payload: { Id: 42 } };
const existingId = "550e8400-e29b-41d4-a716-446655440000";

test("upgrades legacy spool rows with a stable UUID", () => {
  const upgraded = ensureEventId(legacyEvent);
  assert.match(upgraded.event_id, /^[0-9a-f-]{36}$/i);
  assert.deepEqual(ensureEventId(upgraded), upgraded);
});

test("preserves an existing valid event ID", () => {
  const event = withEventId(legacyEvent, existingId);
  assert.deepEqual(ensureEventId(event), event);
  assert.equal(ensureEventId(event).event_id, existingId);
});

test("fails closed for malformed existing event IDs", () => {
  assert.throws(() => ensureEventId({ ...legacyEvent, event_id: "invalid" }));
});
