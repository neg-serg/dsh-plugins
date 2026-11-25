##
# Package: one dsh plugin
#
# Purpose: stage a plugin directory as a store path with `package.json` and
#   `lib/` at its root. That shape is the contract the host relies on twice:
#
#   * `dsh plugin install` takes it as a `file:` dependency, and
#     `dsh-tui-ensure.sh` re-pins the spec on every rebuild (the store path
#     moves), so the profile's node_modules copy is a real directory pnpm owns;
#   * `seed_pkg <name> <path>` (same script) repairs a package.json or lib/ that
#     pnpm's hoisted-linker reconciliation dropped.
#
# Everything in the directory ships, tests included: the packaging is a copy,
# not a build, and hiding test.mjs from the store would make the shipped tree
# differ from the one the suites run against.
{ lib, runCommand, name }:
let
  manifest = lib.importJSON (./plugins + "/${name}/package.json");
in
runCommand "${name}-${manifest.version}" {
  meta = {
    description = manifest.description or "${name} — a DeepSeek Harness plugin";
    homepage = "https://github.com/neg-serg/dsh-plugins";
    license = lib.licenses.mit;
    platforms = lib.platforms.linux;
  };
} ''
  mkdir -p $out
  cp -r ${./plugins + "/${name}"}/. $out/
''
