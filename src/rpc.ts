import { Rpc } from "@opencode/plugin/rpc"

const emptyObject = { type: "object", additionalProperties: false } as const

const source = { type: "string", enum: ["override", "option", "default"] } as const

const stateSchema = {
  type: "object",
  properties: {
    settings: {
      type: "object",
      properties: {
        enabled: { type: "boolean" },
        provider: { type: "string" },
        model: { type: "string" },
      },
      required: ["enabled", "provider", "model"],
      additionalProperties: false,
    },
    provenance: {
      type: "object",
      properties: { enabled: source, provider: source, model: source },
      required: ["enabled", "provider", "model"],
      additionalProperties: false,
    },
  },
  required: ["settings", "provenance"],
  additionalProperties: false,
} as const

const invalidArgument = {
  type: "object",
  properties: { field: { type: "string" } },
  required: ["field"],
  additionalProperties: false,
} as const

export const Claudish = Rpc.define({
  id: "claudish",
  methods: {
    getState: {
      input: emptyObject,
      output: stateSchema,
    },
    setOverride: {
      input: {
        type: "object",
        properties: {
          patch: {
            type: "object",
            properties: { enabled: { type: "boolean" } },
            additionalProperties: false,
          },
        },
        required: ["patch"],
        additionalProperties: false,
      },
      output: stateSchema,
      errors: { invalid_argument: invalidArgument },
    },
    resetOverrides: {
      input: emptyObject,
      output: stateSchema,
    },
    getRewrite: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          messageID: { type: "string" },
          retry: { type: "boolean" },
        },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          status: { type: "string", enum: ["none", "pending", "ready", "skipped", "failed"] },
          messageID: { type: "string" },
          text: { type: "string" },
          label: { type: "string" },
          reason: { type: "string" },
          startedAt: { type: "number" },
        },
        required: ["status"],
        additionalProperties: false,
      },
      errors: { invalid_argument: invalidArgument },
    },
  },
  events: {
    rewriteUpdated: {
      schema: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          messageID: { type: "string" },
          status: { type: "string", enum: ["none", "pending", "ready", "skipped", "failed"] },
        },
        required: ["sessionID", "messageID", "status"],
        additionalProperties: false,
      },
    },
    stateUpdated: { schema: emptyObject },
  },
})
