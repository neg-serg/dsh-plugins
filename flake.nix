{
  description = "dsh-plugins — the DeepSeek Harness plugins developed for the trantor setup";

  # Pinned to the revision /etc/nixos runs, so a standalone build here and the
  # host build resolve to the same derivations. A consumer overrides it with
  # `inputs.dsh-plugins.inputs.nixpkgs.follows = "nixpkgs"` (the host does).
  inputs.nixpkgs.url = "github:NixOS/nixpkgs/2786a2a72088ecf32aea5b3ec52099e6a7cff78f";

  outputs =
    { self, nixpkgs }:
    let
      systems = [ "x86_64-linux" ];
      forAllSystems = nixpkgs.lib.genAttrs systems;

      # The set is an explicit allow-list, never `builtins.readDir`: these
      # names are the host profile's roster (modules/user/nix-maid/apps/
      # dsh-terminal-plugins.nix) and a stray directory must not silently
      # become a package. Adding a plugin means adding a line here.
      names = [
        "dsh-advisor"
        "dsh-agent-usage-reminder"
        "dsh-ast-grep"
        "dsh-category-skill-reminder"
        "dsh-checkpoint"
        "dsh-compaction-todo-preserver"
        "dsh-debug"
        "dsh-delegate-task-retry"
        "dsh-desktop"
        "dsh-diff"
        "dsh-eval"
        "dsh-hashline"
        "dsh-herdr"
        "dsh-hub"
        "dsh-json-error-recovery"
        "dsh-keyword-detector"
        "dsh-mode"
        "dsh-model-hotkeys"
        "dsh-notepad-write-guard"
        "dsh-notify-input"
        "dsh-plan-format-validator"
        "dsh-read-tags"
        "dsh-rules-injector"
        "dsh-secrets-masker"
        "dsh-session-tools"
        "dsh-snapcompact"
        "dsh-statusline"
        "dsh-task-resume-info"
        "dsh-ttsr"
        "dsh-worktree"
      ];

      # Suites that do not import a `@deepseek-ai/*` peer, so they can run in a
      # plain sandbox with nothing but node. The rest import the harness's
      # packages and are exercised by `scripts/test.sh` in CI, where the peers
      # are installed from the npm registry.
      standalone = [
        "dsh-diff"
        "dsh-herdr"
        "dsh-notepad-write-guard"
        "dsh-statusline"
      ];

      mkPackages =
        pkgs:
        let
          plugins = nixpkgs.lib.genAttrs names (
            name: pkgs.callPackage ./package.nix { inherit name; }
          );
          bundle = pkgs.linkFarm "dsh-plugins" (
            map (name: {
              inherit name;
              path = plugins.${name};
            }) names
          );
        in
        plugins
        // {
          # Every plugin in one store path, for `nix build` and for a consumer
          # that wants the whole set. Individual plugins are the real interface.
          inherit bundle;
          default = bundle;
        };
    in
    {
      # `nix build .#<plugin>` / `nix build .#default` (the bundle).
      packages = forAllSystems (system: mkPackages nixpkgs.legacyPackages.${system});

      # The gate: every plugin builds, and the peer-free suites still pass.
      checks = forAllSystems (
        system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
          all = self.packages.${system};
        in
        {
          inherit (all) bundle;

          # The suites run from a writable copy: a store path is read-only and
          # the tests may write next to themselves.
          standalone-tests = pkgs.runCommand "dsh-plugins-standalone-tests" {
            nativeBuildInputs = [ pkgs.nodejs ];
          } ''
            set -eu
            export HOME=$TMPDIR/home
            mkdir -p "$HOME" work
            cd work
            ${nixpkgs.lib.concatMapStrings (name: ''
              cp -r ${all.${name}} ${name}
              echo "== ${name}"
              ( cd ${name} && node test.mjs )
            '') (builtins.filter (name: builtins.elem name standalone) names)}
            touch $out
          '';
        }
      );

      formatter = forAllSystems (system: nixpkgs.legacyPackages.${system}.nixfmt-rfc-style);
    };
}
