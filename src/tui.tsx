import { Plugin } from "@opencode/plugin/tui"
import { SyntaxStyle } from "@opentui/core"
import { StatusChip } from "./tui/chip.js"
import { registerCommand } from "./tui/command.js"
import { createModel } from "./tui/model.js"
import { PANEL_NAME, RewritePanel } from "./tui/panel.js"

export default Plugin.define({
  id: "claudish-tui",
  setup(context) {
    const model = createModel(context.client, {
      location: context.location?.directory,
      panelOpen: (sessionID) => {
        const panel = context.ui.panel.current()
        return panel?.name === PANEL_NAME && panel.sessionID === sessionID
      },
      toast: (toast) => context.ui.toast.show(toast),
    })
    const syntaxStyle = SyntaxStyle.fromStyles(
      { default: { fg: context.theme.text.base } },
      context.renderer.nativeScene,
    )

    const disposePanel = context.ui.slot({
      append: "session.panel",
      render: (input) => <RewritePanel input={input} model={model} theme={context.theme} syntaxStyle={syntaxStyle} />,
    })
    const disposeChip = context.ui.slot({
      append: "prompt.footer.status",
      render: () => <StatusChip model={model} theme={context.theme} />,
    })
    registerCommand(context, model)

    return async () => {
      disposePanel()
      disposeChip()
      model.dispose()
      await context.renderer.idle()
      syntaxStyle.destroy()
    }
  },
})
