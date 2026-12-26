import { tr } from "../i18n";
// A bare Gemini or Claude model can be served by several unrelated providers.
const agyProvider = /^(?:agy(?:-cli)?|antigravity(?:-cli)?|google-antigravity)$/i;

export function isAgyModel(model = "", provider = ""): boolean {
  return agyProvider.test(provider.trim()) ||
    model.trim().split(/[/:]/).slice(0, -1).some(part => agyProvider.test(part));
}

export function rejectAgyModel(model?: string, provider?: string): void {
  if (isAgyModel(model, provider)) throw new Error(tr("该模型由 Antigravity 提供，请切换到 Antigravity 或选择其他模型。", "This model is provided by Antigravity. Switch to Antigravity or choose a different model."));
}
