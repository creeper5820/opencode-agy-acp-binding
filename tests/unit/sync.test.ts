import type { LanguageModelV3Prompt } from "@ai-sdk/provider";
import { describe, expect, it } from "vitest";
import { MemorySessionStore } from "../../src/core/sync/anchor-store.js";
import {
  hashPromptMessages,
  isToolMediaMessage,
  TOOL_MEDIA_PREFIX,
  trailingUserStartIndex,
} from "../../src/core/sync/hashing.js";
import {
  buildPiggybackPayload,
  decideFork,
  decideSync,
  planToolBoundaryDelivery,
  type SessionRecord,
} from "../../src/core/sync/sync-planner.js";
import { stableFingerprint } from "../../src/provider/live-session.js";

function userMsg(text: string) {
  return { role: "user" as const, content: [{ type: "text" as const, text }] };
}

function assistantToolCall(callId: string, toolName: string) {
  return {
    role: "assistant" as const,
    content: [{ type: "tool-call" as const, toolCallId: callId, toolName, input: { path: "a.ts" } }],
  };
}

function toolResult(callId: string, toolName: string, value: string) {
  return {
    role: "tool" as const,
    content: [
      {
        type: "tool-result" as const,
        toolCallId: callId,
        toolName,
        output: { type: "text" as const, value },
      },
    ],
  };
}

describe("sync planner: piggyback, compact, revert, unrevert, fork", () => {
  it("keeps fingerprint identical across Agent, tool, and system changes (account + cwd only)", () => {
    const fp1 = stableFingerprint("alice@gmail.com", "/repo");
    const fp2 = stableFingerprint("alice@gmail.com", "/repo");
    const fp3 = stableFingerprint("alice@gmail.com", "/other-repo");
    expect(fp1).toBe(fp2);
    expect(fp1).not.toBe(fp3);
  });

  it("extracts tool results AND trailing steered user messages for immediate tool-boundary piggybacking", () => {
    const fp = "fp-1";
    const promptTurn1: LanguageModelV3Prompt = [userMsg("inspect repo")];
    const record: SessionRecord = {
      agySessionId: "agy-1",
      fingerprint: fp,
      messageHashes: hashPromptMessages(promptTurn1),
      interrupted: false,
      pendingTurn: true,
      deliveredCount: 1,
      updatedAt: Date.now(),
    };

    const promptStep2: LanguageModelV3Prompt = [
      userMsg("inspect repo"),
      assistantToolCall("tc_1", "read"),
      toolResult("tc_1", "read", "file contents here"),
      userMsg("Wait! Ignore that and check package.json instead."),
    ];

    const decision = decideSync(record, promptStep2, fp);
    expect(decision.kind).toBe("continue");
    if (decision.kind === "continue") {
      expect(decision.toolResults).toHaveLength(1);
      expect(decision.toolResults[0]!.toolCallId).toBe("tc_1");
      expect(decision.trailingUserBlocks).toEqual([
        { type: "text", text: "Wait! Ignore that and check package.json instead." },
      ]);

      const piggy = buildPiggybackPayload({
        metaBlock:
          '<opencode-meta-update seq="1">\n  <agent-mode from="plan" to="build" />\n</opencode-meta-update>',
        metaLabel: "meta#1(plan→build)",
        trailingUserBlocks: decision.trailingUserBlocks,
      });
      expect(piggy).toBeDefined();
      expect(piggy!.labels).toEqual(["meta#1(plan→build)", "user-steer"]);
      expect(piggy!.textBlocks[0]).toContain("<opencode-meta-update");
      expect(piggy!.textBlocks[1]).toContain("<opencode-user-steer>");
      expect(piggy!.textBlocks[1]).toContain("check package.json instead");
    }
  });

  it("never drops user messages with [Image 1] attachments right after a tool result and routes media steers via prompt turn", () => {
    const fp = "fp-1";
    const promptTurn1: LanguageModelV3Prompt = [userMsg("check CI")];
    const record: SessionRecord = {
      agySessionId: "agy-1",
      fingerprint: fp,
      messageHashes: hashPromptMessages(promptTurn1),
      interrupted: false,
      pendingTurn: true,
      deliveredCount: 1,
      updatedAt: Date.now(),
    };

    const realUserWithImages = {
      role: "user" as const,
      content: [
        { type: "text" as const, text: "[Image 1] [Image 2] Keep the TUI panel fixed-size" },
        { type: "file" as const, mediaType: "image/png", data: "iVBORw0KGgoAAA1" },
        { type: "file" as const, mediaType: "image/png", data: "iVBORw0KGgoAAA2" },
      ],
    };
    const syntheticToolMedia = {
      role: "user" as const,
      content: [
        { type: "text" as const, text: TOOL_MEDIA_PREFIX },
        { type: "file" as const, mediaType: "image/png", data: "toolImageBase64" },
      ],
    };

    expect(isToolMediaMessage(realUserWithImages)).toBe(false);
    expect(isToolMediaMessage(syntheticToolMedia)).toBe(true);

    const promptStep2: LanguageModelV3Prompt = [
      userMsg("check CI"),
      assistantToolCall("tc_1", "shell"),
      toolResult("tc_1", "shell", "Command moved to background"),
      syntheticToolMedia,
      realUserWithImages,
      userMsg("User requested that active blocking work be moved to the background."),
    ];

    // Synthetic tool media is NOT counted as a real trailing user message
    expect(trailingUserStartIndex(promptStep2)).toBe(4);

    const decision = decideSync(record, promptStep2, fp);
    expect(decision.kind).toBe("continue");
    if (decision.kind === "continue") {
      // Synthetic tool media folded onto tool result
      expect(decision.toolResults).toHaveLength(1);
      expect(decision.toolResults[0]!.outcome.images).toEqual([
        { data: "toolImageBase64", mimeType: "image/png" },
      ]);
      // Real user text + both images + follow-up text ALL preserved intact!
      expect(decision.trailingUserBlocks).toEqual([
        { type: "text", text: "[Image 1] [Image 2] Keep the TUI panel fixed-size" },
        { type: "image", data: "iVBORw0KGgoAAA1", mimeType: "image/png" },
        { type: "image", data: "iVBORw0KGgoAAA2", mimeType: "image/png" },
        { type: "text", text: "User requested that active blocking work be moved to the background." },
      ]);

      // Media-bearing steer uses lightweight MCP handoff + defers full text+images to ACP session/prompt
      const plan = planToolBoundaryDelivery({
        metaBlock: '<opencode-meta-update seq="1" />',
        metaLabel: "meta#1",
        trailingUserBlocks: decision.trailingUserBlocks,
      });
      expect(plan.piggyback?.images).toBeUndefined();
      expect(plan.piggyback?.labels).toEqual(["meta#1", "media-handoff"]);
      expect(plan.deferredPromptBlocks).toEqual(decision.trailingUserBlocks);
    }
  });

  it("distinguishes compact rebuild, revert rebuild, and unrevert anchor recovery", async () => {
    const fp = "fp-1";
    const store = new MemorySessionStore();

    const pLong: LanguageModelV3Prompt = [
      userMsg("turn 1"),
      { role: "assistant", content: [{ type: "text", text: "reply 1" }] },
      userMsg("turn 2"),
    ];
    const recordLong: SessionRecord = {
      agySessionId: "agy-original",
      fingerprint: fp,
      messageHashes: hashPromptMessages(pLong),
      interrupted: false,
      metaState: {
        agent: "build",
        activeTools: ["read", "edit"],
        registeredTools: ["read", "edit"],
        systemEntries: {},
        seq: 2,
      },
      updatedAt: Date.now(),
    };
    await store.saveAnchor("ses-1", {
      agySessionId: recordLong.agySessionId,
      fingerprint: fp,
      messageHashes: recordLong.messageHashes,
      metaState: recordLong.metaState,
      savedAt: Date.now(),
    });

    // 1) Compaction replacement -> compact_rebuild
    const pCompacted: LanguageModelV3Prompt = [
      userMsg("## Objective\nSummary of older conversation"),
      userMsg("next task"),
    ];
    expect(decideSync(recordLong, pCompacted, fp).kind).toBe("compact_rebuild");

    // 2) Revert back to turn 1 -> revert_rebuild (clean session, no future memory leak)
    const pReverted: LanguageModelV3Prompt = [userMsg("turn 1 edited")];
    expect(decideSync(recordLong, pReverted, fp).kind).toBe("revert_rebuild");

    // 3) User immediately Unreverts back to original history + new message -> unrevert_resume!
    const recordAfterRevert: SessionRecord = {
      agySessionId: "agy-reverted",
      fingerprint: fp,
      messageHashes: hashPromptMessages(pReverted),
      interrupted: false,
      updatedAt: Date.now(),
    };
    const pUnreverted: LanguageModelV3Prompt = [
      ...pLong,
      { role: "assistant", content: [{ type: "text", text: "reply 2" }] },
      userMsg("turn 3 after unrevert"),
    ];
    const anchors = await store.getAnchors("ses-1");
    const unrevertDecision = decideSync(recordAfterRevert, pUnreverted, fp, { anchors });
    expect(unrevertDecision.kind).toBe("unrevert_resume");
    if (unrevertDecision.kind === "unrevert_resume") {
      expect(unrevertDecision.anchor.agySessionId).toBe("agy-original");
      expect(unrevertDecision.anchor.metaState?.agent).toBe("build");
      expect(unrevertDecision.blocks).toEqual([{ type: "text", text: "turn 3 after unrevert" }]);
    }
  });

  it("handles Tip Fork (native fork + inherited metaState) vs Mid-History Fork (clean rebuild)", () => {
    const fp = "fp-1";
    const parentPrompt: LanguageModelV3Prompt = [
      userMsg("step 1"),
      { role: "assistant", content: [{ type: "text", text: "done 1" }] },
      userMsg("step 2"),
    ];
    const parentRecord: SessionRecord = {
      agySessionId: "agy-parent",
      fingerprint: fp,
      messageHashes: hashPromptMessages(parentPrompt),
      interrupted: false,
      metaState: {
        agent: "plan",
        activeTools: ["read"],
        registeredTools: ["read", "edit"],
        systemEntries: {},
        seq: 1,
      },
      updatedAt: Date.now(),
    };

    // Tip fork from parent's latest tip
    const childTipPrompt: LanguageModelV3Prompt = [
      ...parentPrompt,
      { role: "assistant", content: [{ type: "text", text: "done 2" }] },
      userMsg("now branch and implement"),
    ];
    const tip = decideFork(parentRecord, childTipPrompt, fp);
    expect(tip.kind).toBe("tip_fork");
    if (tip.kind === "tip_fork") {
      expect(tip.sourceAgySessionId).toBe("agy-parent");
      expect(tip.inheritedMetaState?.agent).toBe("plan");
      expect(tip.deltaBlocks).toEqual([{ type: "text", text: "now branch and implement" }]);
    }

    // Mid-history fork from step 1 (parent already has step 2) -> must NOT leak step 2!
    const childMidPrompt: LanguageModelV3Prompt = [
      userMsg("step 1"),
      { role: "assistant", content: [{ type: "text", text: "done 1" }] },
      userMsg("alternative step 2"),
    ];
    const mid = decideFork(parentRecord, childMidPrompt, fp);
    expect(mid.kind).toBe("mid_fork_rebuild");
  });
});
