import { Rpc } from "@opencode/plugin/rpc"
import { PROVIDER_IDS } from "./protocol.js"

const emptyObject = { type: "object", additionalProperties: false } as const

const source = { type: "string", enum: ["override", "option", "default"] } as const

const settingProperties = {
  enabled: { type: "boolean" },
  provider: { type: "string", enum: PROVIDER_IDS },
  model: { type: "string" },
  ollamaUrl: { type: "string" },
  anthropicUrl: { type: "string" },
  openaiUrl: { type: "string" },
  openaiEffort: { type: "string" },
  codexEffort: { type: "string" },
  anthropicMaxTokens: { type: "number" },
  style: { type: "string", enum: ["", "tldr", "5y", "caveman"] },
  language: { type: "string" },
  minChars: { type: "number" },
  promptFile: { type: "string" },
  timeoutMs: { type: "number" },
} as const

const settingKeys = Object.keys(settingProperties) as Array<keyof typeof settingProperties>

const stateSchema = {
  type: "object",
  properties: {
    settings: {
      type: "object",
      properties: settingProperties,
      required: settingKeys,
      additionalProperties: false,
    },
    provenance: {
      type: "object",
      properties: Object.fromEntries(settingKeys.map((key) => [key, source])) as Record<
        keyof typeof settingProperties,
        typeof source
      >,
      required: settingKeys,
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
            properties: {
              enabled: { type: "boolean" },
              style: settingProperties.style,
              language: { type: "string" },
              model: { type: "string" },
            },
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
          provider: { type: "string" },
          model: { type: "string" },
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
          kind: {
            type: "string",
            enum: ["timeout", "unreachable", "model_missing", "provider_error", "empty", "truncated", "no_model"],
          },
          reason: { type: "string" },
          provider: { type: "string" },
          model: { type: "string" },
        },
        required: ["sessionID", "messageID", "status"],
        additionalProperties: false,
      },
    },
    stateUpdated: { schema: emptyObject },
  },
})
