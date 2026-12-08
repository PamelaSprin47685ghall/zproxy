import { expect, test } from "bun:test";
import { PrefixAffinity } from "./router/affinity.mjs";
import { StateStore } from "./router/state-store.mjs";

for (const backend of ["memory", "sqlite"]) {
  test(`a sibling cannot overwrite the warm shared prefix (${backend})`, () => {
    let now = 100;
    const store = backend === "sqlite" ? new StateStore({ path: ":memory:", now: () => now }) : null;
    const affinity = new PrefixAffinity({ store, now: () => now, ttlMs: 100, minPrefixBytes: 1 });
    const main = { digest: "shared", length: 10_000 };
    const branch = { digest: "branch", length: 12_000 };
    try {
      affinity.remember("A", [main]);
      now += 1;
      affinity.remember("B", [main, branch]);
      expect(affinity.lookup(["B", "A"], { digests: [main] }).matchedUnit).toBe("A");
      expect(affinity.lookup(["A", "B"], { digests: [main, branch] }).matchedUnit).toBe("B");
      now = 200;
      affinity.remember("B", [main]);
      expect(affinity.lookup(["A", "B"], { digests: [main] }).matchedUnit).toBe("B");
    } finally {
      store?.close();
    }
  });
}
