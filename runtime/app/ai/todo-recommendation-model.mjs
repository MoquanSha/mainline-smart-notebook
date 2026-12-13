import { readFile } from "node:fs/promises";
import { changeNote } from "../../../desktop/notebook.mjs";
import { validateModelPicks } from "./todo-recommendations.ts";

// Enabled by default on macOS desktop; checks either environment key or Keychain-stored API key.
export function recommendationModelAvailable(settings, hasProviderKey = Boolean(process.env.DEEPSEEK_API_KEY)) {
  const enabledByEnv = process.env.MAINLINE_TODO_RECOMMEND_MODEL !== "0" && Boolean(process.env.MAINLINE_TODO_RECOMMEND_MODEL);
  return enabledByEnv && settings?.aiMode === "deepseek" && Boolean(hasProviderKey);
}

export async function modelPicks(context, settings, run = changeNote) {
  const [instructions, schema] = await Promise.all([
    readFile(new URL("./todo-recommendations-prompt.md", import.meta.url), "utf8"),
    readFile(new URL("./todo-recommendations-schema.json", import.meta.url), "utf8"),
  ]);
  async function rank(candidates) {
    const batch = {
      ...context,
      candidates,
    };
    const reply = await run({ settings }, {
      action: "provider.run",
      provider: "deepseek",
      json: true,
      failureLabel: "待办推荐",
      system: instructions + "\nJSON Schema\n" + schema,
      prompt: JSON.stringify(batch),
    }, ["settings"]);
    let raw;
    try { raw = JSON.parse(reply.value); } catch { return null; }
    return validateModelPicks(raw, batch);
  }
  // Consider every eligible item on large boards, including items added at the end.
  const batchSize = 40;
  let candidates = context.candidates;
  while (candidates.length > batchSize) {
    const ids = new Set();
    for (let i = 0; i < candidates.length; i += batchSize) {
      const picks = await rank(candidates.slice(i, i + batchSize));
      if (!picks) return null;
      for (const pick of picks) ids.add(pick.todoId);
    }
    candidates = candidates.filter(c => ids.has(c.id));
  }
  return candidates.length ? rank(candidates) : [];
}
