import { randomUUID } from "node:crypto";

// Assign once, before writing to the durable spool. The ID travels unchanged on every retry.
export function withEventId(event, id = randomUUID()) {
  if (!event || typeof event !== "object" || Array.isArray(event)) {
    throw new Error("Event must be an object");
  }
  if (typeof id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) {
    throw new Error("Event ID must be a UUID");
  }
  return { ...event, event_id: id };
}


// Preserve valid IDs already written to disk; upgrade legacy spool rows exactly once.
export function ensureEventId(event) {
  if (event && Object.hasOwn(event, "event_id")) {
    return withEventId(event, event.event_id);
  }
  return withEventId(event);
}
