import { Rpc } from "@opencode/plugin/rpc";
import { RPC_ID } from "./constants.js";

const ANY_OBJECT = {
  type: "object",
  additionalProperties: true,
} as const;

export const BindingRpc = Rpc.define({
  id: RPC_ID,
  methods: {
    getStatus: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
        },
        additionalProperties: false,
      },
      output: ANY_OBJECT,
    },
    getTrace: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          afterSeq: { type: "number" },
          limit: { type: "number" },
          channel: { type: "string" },
        },
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          frames: { type: "array", items: ANY_OBJECT },
          latestSeq: { type: "number" },
        },
        required: ["frames", "latestSeq"],
        additionalProperties: false,
      },
    },
    getTraceDetail: {
      input: {
        type: "object",
        properties: {
          seq: { type: "number" },
        },
        required: ["seq"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          found: { type: "boolean" },
          frame: ANY_OBJECT,
        },
        required: ["found"],
        additionalProperties: false,
      },
    },
    clearTrace: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
        },
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          cleared: { type: "boolean" },
        },
        required: ["cleared"],
        additionalProperties: false,
      },
    },
    refresh: {
      input: {
        type: "object",
        properties: {
          scope: { type: "string", enum: ["all", "models", "usage"] },
        },
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          started: { type: "boolean" },
        },
        required: ["started"],
        additionalProperties: false,
      },
    },
  },
  events: {
    "status.updated": {
      schema: ANY_OBJECT,
    },
    "trace.frame": {
      schema: {
        type: "object",
        properties: {
          mode: { type: "string", enum: ["append", "update"] },
          frame: ANY_OBJECT,
        },
        required: ["mode", "frame"],
        additionalProperties: false,
      },
    },
    alert: {
      schema: {
        type: "object",
        properties: {
          level: { type: "string", enum: ["info", "warning", "error"] },
          title: { type: "string" },
          message: { type: "string" },
          sessionID: { type: "string" },
          at: { type: "number" },
        },
        required: ["level", "title", "message", "at"],
        additionalProperties: false,
      },
    },
  },
});
