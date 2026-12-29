import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parsePassStamp, permitLines } from "../src/utils/passes.ts";

describe("pass permit text", () => {
  it("formats the approved permit as two lines", () => {
    assert.deepEqual(
      permitLines("Иван Иванов | 4510 123456", "Единоразовый въезд на территорию ВС РФ", "30.11.2026 21:00", "30.11.2026 21:30"),
      [
        "Иван Иванов | 4510 123456",
        "Единоразовый въезд на территорию ВС РФ с 30.11.2026 21:00 по 30.11.2026 21:30",
      ],
    );
  });

  it("accepts a real stamp and rejects a broken date", () => {
    assert.notEqual(parsePassStamp("30.11.2026 21:00"), null);
    assert.equal(parsePassStamp("31.02.2026 21:00"), null);
    assert.equal(parsePassStamp("30.11.2026 25:00"), null);
    assert.equal(parsePassStamp("30.11.2026"), null);
    assert.ok((parsePassStamp("30.11.2026 21:30")?.getTime() ?? 0) > (parsePassStamp("30.11.2026 21:00")?.getTime() ?? 0));
  });
});
