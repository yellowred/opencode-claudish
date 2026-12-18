import type { Plugin } from "@opencode/plugin/tui"
import type { Model } from "./model.js"
import { PANEL_NAME } from "./panel.js"
import { describeSetting, parseCommand, USAGE } from "./parse.js"

export function registerCommand(context: Plugin.Context, model: Model): void {
  const toast = (message: string, variant: "info" | "success" | "error" = "info") =>
    context.ui.toast.show({ title: "claudish", message, variant })

  const currentSession = (): string | undefined => {
    const route = context.ui.router.current()
    return route.type === "session" ? route.sessionID : undefined
  }

  const run = async (input: string | undefined): Promise<void> => {
    const command = parseCommand(input)
    try {
      switch (command.kind) {
        case "panel":
          if (!context.ui.panel.open(PANEL_NAME)) toast("Open a session first to show the panel.", "error")
          return
        case "enabled":
          await model.setEnabled(command.enabled)
          toast(`Rewrites are ${command.enabled ? "on" : "off"}.`, "success")
          return
        case "reset":
          await model.resetOverrides()
          toast("Overrides cleared; settings come from the plugin options.", "success")
          return
        case "retry": {
          const sessionID = currentSession()
          if (!sessionID) return toast("Open a session first.", "error")
          await model.fetchRewrite(sessionID, true)
          context.ui.panel.open(PANEL_NAME)
          return
        }
        case "override": {
          const state = await model.setOverride(command.patch)
          toast(state ? describeSetting(state, command.key) : "Saved.", "success")
          return
        }
        case "invalid":
          toast(command.message, "error")
      }
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error), "error")
    }
  }

  context.keymap.layer(() => ({
    mode: "global",
    commands: [
      {
        id: "claudish",
        title: "Claudish: plain-English rewrites",
        description: USAGE,
        slash: { name: "claudish", arguments: true },
        run: (input) => {
          void run(input)
        },
      },
    ],
  }))
}
