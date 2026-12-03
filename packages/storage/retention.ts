import type { Engine } from "../persistence/engine.js";
import type { ObjectStore } from "./s3.js";

export async function collectExpiredObjects(
  engine: Engine,
  store: ObjectStore,
  now = Date.now(),
) {
  await engine.expireRetention();
  const grace = now - 24 * 60 * 60 * 1000;
  let removed = 0;
  for await (const item of store.scan()) {
    if (
      item.updated.getTime() < grace &&
      !(await engine.stillReferenced(item.key))
    ) {
      await store.remove(item.key);
      removed++;
    }
  }
  return removed;
}
