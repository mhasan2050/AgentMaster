import { strict as assert } from "node:assert";
import { test } from "node:test";
import { costMicros, reservationMicros, toolRunReservationMicros, usdToMicros } from "../server/money.js";

test("validates budgets in cents and converts to microdollars", () => {
  assert.equal(usdToMicros(25.34), 25_340_000);
  assert.equal(usdToMicros(0), 0);
  for (const bad of [-1, 0.001, Infinity, "20", 1_000_001]) assert.throws(() => usdToMicros(bad));
});

test("calculates provider charges from reported token usage", () => {
  assert.equal(costMicros(1000, 100, 2, 10), 3000);
  assert.equal(costMicros(1, 1, 0.15, 0.6), 1);
});

test("reserves for both input and bounded output", () => {
  const first = reservationMicros("a", "role", 1, 2);
  assert.ok(first > costMicros(1, 512, 1, 2));
  assert.ok(reservationMicros("a longer task", "role", 1, 2) > first);
});

test("a tool-using run reserves for its worst case across every model call", () => {
  const limits = { steps: 5, calls: 6, resultBytes: 6000, outputTokens: 1024 };
  const reserved = toolRunReservationMicros("task", "role", 2000, limits, 1, 2);
  // Every step may resend all tool results and all earlier output, and produce a full-length reply.
  const worstStepInput = 4 + 4 + 2000 + 6 * 6000 + 4 * 1024;
  assert.ok(reserved >= costMicros(5 * worstStepInput, 5 * 1024, 1, 2));
  assert.ok(reserved > 5 * reservationMicros("task", "role", 1, 2));
  assert.ok(toolRunReservationMicros("task", "role", 9000, limits, 1, 2) > reserved);
});
