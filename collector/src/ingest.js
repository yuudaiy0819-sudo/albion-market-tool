export function validateIngestAcknowledgement(result, expectedCount) {
  if (!result || typeof result !== "object" || Array.isArray(result) || result.ok !== true) {
    throw new Error("Ingest response did not confirm success");
  }
  const { received, inserted, duplicates } = result;
  if (!Number.isSafeInteger(received) || received !== expectedCount ||
      !Number.isSafeInteger(inserted) || inserted < 0 ||
      !Number.isSafeInteger(duplicates) || duplicates < 0 ||
      inserted + duplicates !== received) {
    throw new Error("Ingest response counts do not account for the full batch");
  }
  return { received, inserted, duplicates };
}
