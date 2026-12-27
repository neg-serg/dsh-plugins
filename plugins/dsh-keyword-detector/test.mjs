#!/usr/bin/env node
/** dsh-keyword-detector functional test. */
import { apply } from "./lib/index.js";
let pass = 0, fail = 0;
const ok = (c, n) => { if (c) { pass++; console.log("  ✅ " + n); } else { fail++; console.log("  ❌ " + n); } };
const listeners = {};
apply({ on: (evt, fn) => { listeners[evt] = fn; } });
ok(typeof listeners["agent/pre-step"] === "function", "pre-step listener registered");
const next = async () => ({ kind: "accept", messages: [] });
(async () => {
  const human = (id, text) => ({ agent: { session: { id } }, messages: [{ role: "user", source: { kind: "user" }, content: text }] });
  // 1. "отвечай коротко" from the human → hint injected
  const r1 = await listeners["agent/pre-step"](human("s1", "Сделай, но коротко"), next);
  ok(r1.messages?.length === 1, "human keyword short → 1 injection");
  ok((r1.messages[0].content?.[0]?.text ?? "").includes("коротко"), "hint mentions short");
  ok((r1.messages[0].content?.[0]?.text ?? "").includes("[keyword:"), "marker present");
  // 2. same message repeated → no re-inject (dedup by text)
  const r2 = await listeners["agent/pre-step"](human("s1", "Сделай, но коротко"), next);
  ok(r2.messages?.length === 0, "same message deduped");
  // 3. neutral message → no injection
  const r3 = await listeners["agent/pre-step"](human("s2", "Продолжай работу"), next);
  ok(r3.messages?.length === 0, "neutral message → no injection");
  // 4. language rule still works on human input
  const r4 = await listeners["agent/pre-step"](human("s3", "не пиши по-китайски"), next);
  ok((r4.messages?.[0]?.content?.[0]?.text ?? "").includes("по-русски"), "language rule hint");
  // 5. subagent relay message (role user, kind agent-message) → ignored
  const rRelay = await listeners["agent/pre-step"]({ agent: { session: { id: "s-relay" } }, messages: [{ role: "user", source: { kind: "agent-message", form: "relay" }, content: "Сделай коротко, в mode новом, проверь факты" }] }, next);
  ok(rRelay.messages?.length === 0, "subagent relay message ignored");
  // 6. plugin / notice / catalog sources with role user → ignored
  for (const kind of ["plugin:keyword-detector", "subagent-settled", "skill-catalog", "agent-instructions"]) {
    const r = await listeners["agent/pre-step"]({ agent: { session: { id: "kind-" + kind } }, messages: [{ role: "user", source: { kind }, content: "коротко, делегируй параллельно, проверь факты, mode" }] }, next);
    ok(r.messages?.length === 0, "non-human source " + kind + " ignored");
  }
  // 7. missing source → fail closed (no hint)
  const rMissing = await listeners["agent/pre-step"]({ agent: { session: { id: "s-nosrc" } }, messages: [{ role: "user", content: "сделай коротко" }] }, next);
  ok(rMissing.messages?.length === 0, "missing source ignored");
  // 8. `model` / `models` do not match the standalone `mode` rule
  const rModel = await listeners["agent/pre-step"](human("s-model", "Смени model и проверь models"), next);
  ok(rModel.messages?.length === 0, "`model`/`models` do not match mode rule");
  // 9. standalone `mode` and Russian `режим` still trigger
  const rMode = await listeners["agent/pre-step"](human("s-mode", "switch mode please"), next);
  ok(rMode.messages?.length === 1, "standalone `mode` still triggers");
  const rRus = await listeners["agent/pre-step"](human("s-rus", "поменяй режим"), next);
  ok(rRus.messages?.length === 1, "Russian `режим` still triggers");
  console.log("\n" + pass + " passed, " + fail + " failed");
  process.exit(fail === 0 ? 0 : 1);
})();
