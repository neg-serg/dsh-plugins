#!/usr/bin/env node
/**
 * dsh-desktop functional test (recipe: agent-deferred §0 — real scenario).
 * Usage: node test.mjs [--live]
 *   --live  also runs mutating-free live checks (windows/focused/screenshot,
 *           CUL doctor). Never clicks/types/moves on its own.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { apply } from "./lib/index.js";
import {
  nativeDoctor, nativeWindows, nativeFocused, nativeScreenshot,
  CulMCP, culDoctor, atspiApps,
} from "./lib/backends.js";

let pass = 0, fail = 0;
const ok = (cond, name) => { if (cond) { pass++; console.log("  ✅ " + name); } else { fail++; console.log("  ❌ " + name); } };

console.log("dsh-desktop tests");

// 1. plugin registers a tool named "desktop" with the full action enum
let registered = null;
apply({ tools: { register: (t) => { registered = t; } } });
ok(registered?.name === "desktop", "tool registered as 'desktop'");
const props = registered?.parameters?.properties ?? {};
const actions = (props.action?.description ?? "").split("|").map((s) => s.trim());
for (const a of ["doctor", "windows", "focused", "screenshot", "focus", "move_window", "resize_window", "type", "press_key", "click", "drag", "scroll", "apps", "state", "set_value", "perform_action"])
  ok(actions.includes(a), "action '" + a + "' in schema");
ok(!!props.backend, "backend param present");
ok(typeof registered.execute === "function", "execute present");
ok(typeof registered.output?.render === "function", "output.render present");

// 2. argument validation (no side effects)
const tool = registered;
async function execThrows(action, args) {
  try { await tool.execute({ action, ...args }, { config: {} }); return false; }
  catch { return true; }
}
(async () => {
  ok(await execThrows("click", {}), "click without target throws");
  ok(await execThrows("drag", {}), "drag without coords throws");
  ok(await execThrows("type", {}), "type without text throws (native)");
  ok(await execThrows("press_key", {}), "press_key without key throws (native)");
  ok(await execThrows("focus", {}), "focus without address throws");
  ok(await execThrows("set_value", { selector: "x" }), "set_value without value throws");

  // 3. native doctor (no daemons). Each probe reports "ok" exactly when the
  // binary is reachable, so the assertion is a property of the probe, not of the
  // runner: CI has no Hyprland and must still pass, while a present binary that
  // fails its probe is still a failure.
  const d = await nativeDoctor();
  const onPath = (bin) =>
    ["/run/current-system/sw/bin", "/usr/bin", ...(process.env.PATH ?? "").split(":")]
      .filter(Boolean)
      .some((dir) => existsSync(join(dir, bin)));
  for (const bin of ["hyprctl", "grim", "wtype"]) {
    if (onPath(bin)) ok(d[bin] === "ok", `${bin} present in PATH → ok`);
    else ok(d[bin] === "missing", `${bin} absent from PATH → missing`);
  }

  const live = process.argv.includes("--live");
  if (live) {
    // 4. live windows/focused
    try {
      const wins = await nativeWindows();
      ok(Array.isArray(wins) && wins.length > 0, "windows: " + wins.length + " entries");
      ok(wins.every((w) => "address" in w && "title" in w), "windows shape");
    } catch (e) { ok(false, "windows live: " + e.message); }
    try {
      const f = await nativeFocused();
      ok(f && "address" in f, "focused window");
    } catch (e) { ok(false, "focused live: " + e.message); }
    // 5. screenshot (writes /tmp/dsh-desktop-test-shot.png)
    try {
      const s = await nativeScreenshot({ path: "/tmp/dsh-desktop-test-shot.png" });
      ok(s.path && s.path.endsWith(".png"), "screenshot path");
    } catch (e) { ok(false, "screenshot live: " + e.message); }
    // 6. CUL doctor + tools
    const cd = await culDoctor("/home/neg/.local/bin/computer-use-linux");
    ok(cd.ok === true && cd.tools >= 10, "CUL doctor: " + (cd.tools ?? cd.error));
    // 7. AT-SPI apps — may be unavailable; must return structured error, not throw
    const apps = await atspiApps("/home/neg/.local/bin/computer-use-linux");
    ok(apps && (apps.apps || apps.error), "atspi apps structured (" + (apps.error ? "bus down" : "ok") + ")");
    // 8. CUL MCP round-trip (list tools) — spawn/kill lifecycle
    const mcp = new CulMCP("/home/neg/.local/bin/computer-use-linux");
    try {
      await mcp.start();
      const tools = await mcp.tools();
      ok(tools.length >= 10, "CUL tools/list: " + tools.length);
    } catch (e) { ok(false, "CUL mcp: " + e.message); }
    finally { mcp.stop(); }
  } else {
    console.log("  (skip live checks; rerun with --live)");
  }

  // Pure unit check: screenshot path is always absolute before reaching grim argv
  // (leading '-' never interpreted as CLI option); numeric region geometry.
  {
    const calls = [];
    const fakeRun = async (bin, argv) => { calls.push({ bin, argv }); return "ok"; };
    const r1 = await nativeScreenshot({ path: "-o" }, "/tmp/dsh-shot-base", fakeRun);
    ok(r1.path === "/tmp/dsh-shot-base/-o" && calls[0].argv[0] === "/tmp/dsh-shot-base/-o", "leading-dash screenshot path is anchored absolute, never an option");
    const r2 = await nativeScreenshot({ window: { x: "10", y: "20", w: "30", h: "40" } }, "/tmp/dsh-shot-base", fakeRun);
    ok(r2.path.startsWith("/tmp/dsh-shot-base/dsh-shot-") && calls[1].argv[0] === "-g" && calls[1].argv[1] === "10,20 30x40", "window region geometry is numeric and path stays last argv item");
    const r3 = await nativeScreenshot({ path: "/tmp/explicit.png" }, "/tmp/other", fakeRun);
    ok(r3.path === "/tmp/explicit.png", "explicit absolute path is preserved unchanged");
  }

  console.log("\n" + pass + " passed, " + fail + " failed");
  process.exit(fail === 0 ? 0 : 1);
})();
