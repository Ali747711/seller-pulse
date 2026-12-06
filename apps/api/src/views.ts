import { fileURLToPath } from "node:url";
import { Eta } from "eta";

const viewsDir = fileURLToPath(new URL("./views", import.meta.url));

const eta = new Eta({
  views: viewsDir,
  autoEscape: true,
});

export function renderTemplate(
  name: "approval" | "approval-result" | "onboard" | "login" | "dashboard" | "reconnect",
  data: object,
): string {
  return eta.render(`./${name}.eta`, data);
}
