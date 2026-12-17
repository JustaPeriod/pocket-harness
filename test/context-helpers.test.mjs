import test from "node:test";
import assert from "node:assert/strict";

import { HarnessCore } from "../dist/agent.js";
import {
  COMPACTION_SYSTEM_PROMPT,
  buildCompactionUserMessage,
  collectGroundingFacts,
  compactionThreshold,
  estimateMessageTokens,
  resolveCompactionReserve,
  resolveKeepRecentTokens,
  resolveSummaryMaxTokens,
  selectCompactionTranscript,
  serializeTranscriptLevel,
  splitCompletedHistory,
} from "../dist/context.js";

test("compaction defaults scale from a 1,048,576 token window", () => {
  const windowSize = 1_048_576;
  const reserve = resolveCompactionReserve(windowSize, undefined, undefined);
  assert.equal(reserve, Math.floor(windowSize * 0.15));
  assert.equal(compactionThreshold(windowSize, reserve), 891_290);
  const keep = resolveKeepRecentTokens(windowSize, undefined);
  assert.equal(keep, 65_536);
  assert.equal(resolveSummaryMaxTokens(windowSize, keep, undefined), 32_768);
  assert.equal(resolveSummaryMaxTokens(windowSize, keep, 100_000), 32_768);
  assert.equal(resolveKeepRecentTokens(windowSize, 12_345), 12_345);
  assert.equal(resolveCompactionReserve(100_000, "20%", undefined), 20_000);
  assert.equal(resolveCompactionReserve(100_000, 30_000, 40_000), 40_000);
  assert.equal(resolveSummaryMaxTokens(131_072, 8_192, undefined), 4_096);
});

test("history split keeps whole recent turns and supports full compaction", () => {
  const messages = [
    { role: "user", content: "first question" },
    { role: "assistant", content: "first answer" },
    { role: "user", content: "second question" },
    { role: "assistant", content: "second answer" },
  ];
  const secondTurnTokens = messages
    .slice(2)
    .reduce((total, message) => total + estimateMessageTokens(message), 0);
  const split = splitCompletedHistory(messages, secondTurnTokens);
  assert.deepEqual(split.older, messages.slice(0, 2));
  assert.deepEqual(split.recent, messages.slice(2));
  const smallTail = splitCompletedHistory(messages, secondTurnTokens - 1);
  assert.deepEqual(smallTail.older, messages);
  assert.deepEqual(smallTail.recent, []);
  const fullReset = splitCompletedHistory(messages, 0);
  assert.deepEqual(fullReset.older, messages);
  assert.deepEqual(fullReset.recent, []);
});

test("compaction transcript reduces in levels and adds grounding facts", () => {
  const messages = [
    { role: "user", content: `Question ${"u".repeat(5_000)}` },
    {
      role: "assistant",
      content: "I will inspect files.",
      tool_calls: [
        {
          id: "call_1",
          type: "function",
          function: {
            name: "write_file",
            arguments: JSON.stringify({
              path: "src/example.ts",
              content: "x".repeat(5_000),
            }),
          },
        },
        {
          id: "call_2",
          type: "function",
          function: {
            name: "shell",
            arguments: JSON.stringify({ command: "npm test -- --runInBand" }),
          },
        },
      ],
    },
    { role: "tool", tool_call_id: "call_1", content: `result ${"r".repeat(5_000)}` },
    { role: "tool", tool_call_id: "call_2", content: `tests ${"t".repeat(5_000)}` },
  ];
  const full = serializeTranscriptLevel(messages, "full");
  assert.ok(full.includes("x".repeat(5_000)));
  const clipped = serializeTranscriptLevel(messages, "outputs_clipped");
  assert.ok(!clipped.includes("r".repeat(5_000)));
  assert.match(clipped, /chars omitted/);
  const removed = serializeTranscriptLevel(messages, "outputs_removed");
  assert.ok(!removed.includes("r".repeat(1_000)));
  assert.equal(removed.includes("chars omitted"), true);
  const userOnly = serializeTranscriptLevel(messages, "user_only");
  assert.ok(userOnly.includes("Question"));
  assert.ok(!userOnly.includes("Assistant:"));
  assert.equal(serializeTranscriptLevel(messages, "omitted"), "[Earlier conversation omitted from the summary request.]");

  const reduced = selectCompactionTranscript(
    messages,
    undefined,
    undefined,
    1_000,
    100,
  );
  assert.notEqual(reduced.level, "full");
  assert.ok(reduced.text.length > 0);

  const facts = collectGroundingFacts(messages);
  assert.deepEqual(facts, [
    "write_file: src/example.ts",
    "shell: npm test -- --runInBand",
  ]);
  const userMessage = buildCompactionUserMessage({
    existingSummary: "previous summary",
    transcriptText: reduced.text,
    transcriptLevel: reduced.level,
    instructions: "preserve API names",
    groundingFacts: facts,
  });
  assert.match(userMessage, /previous summary/);
  assert.match(userMessage, /Grounding facts/);
  assert.match(userMessage, /write_file: src\/example\.ts/);
  assert.match(userMessage, /preserve API names/);
  assert.ok(COMPACTION_SYSTEM_PROMPT.includes("## Open work"));
});

test("tool pruning protects the newest tokens, requires savings, and archives the original", () => {
  const core = new HarnessCore({}, {});
  const oldOutput = "A".repeat(8_000);
  const newOutput = "B".repeat(12_000);
  const session = {
    systemPrompt: "sys",
    historySummary: undefined,
    archivedMessages: [],
    messages: [
      { role: "user", content: "current" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "old_call",
            type: "function",
            function: { name: "read_file", arguments: JSON.stringify({ path: "a" }) },
          },
          {
            id: "new_call",
            type: "function",
            function: { name: "read_file", arguments: JSON.stringify({ path: "b" }) },
          },
        ],
      },
      { role: "tool", tool_call_id: "old_call", content: oldOutput },
      { role: "tool", tool_call_id: "new_call", content: newOutput },
    ],
  };
  const changed = core.pruneOldToolOutputs(session, 3_000, [], {
    protectTokens: 2_500,
    minSavingsTokens: 200,
  });
  assert.equal(changed, true);
  assert.match(session.messages[2].content, /^\[Earlier tool output omitted/);
  assert.equal(session.messages[3].content, newOutput);
  assert.equal(session.archivedMessages.length, 1);
  assert.equal(session.archivedMessages[0].content, oldOutput);
});
