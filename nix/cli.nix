{
  lib,
  buildNpmPackage,
  importNpmLock,
  makeWrapper,
  nodejs_22,
  skill,
}:

buildNpmPackage {
  pname = "obelisk-cli";
  version = (lib.importJSON ../packages/cli/package.json).version;
  src = lib.fileset.toSource {
    root = ../.;
    fileset = lib.fileset.unions [
      ../LICENSE
      ../package.json
      ../package-lock.json
      ../packages
      ../tsconfig.json
    ];
  };

  nodejs = nodejs_22;
  npmDeps = importNpmLock { npmRoot = ../.; };
  npmConfigHook = importNpmLock.npmConfigHook;
  # Only sibling workspaces use native modules; the CLI uses Node's built-in SQLite.
  npmRebuildFlags = [ "--ignore-scripts" ];
  npmBuildScript = "build:cli";
  nativeBuildInputs = [ makeWrapper ];

  installPhase = ''
    runHook preInstall
    mkdir -p "$out/lib/obelisk" "$out/bin" "$out/share/skills/obelisk"
    cp -r packages/cli/{dist,package.json,README.md} LICENSE "$out/lib/obelisk/"
    makeWrapper ${nodejs_22}/bin/node "$out/bin/obelisk" \
      --add-flags "$out/lib/obelisk/dist/cli/src/obelisk.js" \
      --prefix PATH : ${lib.makeBinPath [ nodejs_22 ]}
    ln -s ${skill}/share/skills/obelisk/obelisk "$out/share/skills/obelisk/obelisk"
    runHook postInstall
  '';

  doInstallCheck = true;
  installCheckPhase = ''
    runHook preInstallCheck
    export HOME="$TMPDIR/cli-home"
    mkdir -p "$HOME"
    test "$("$out/bin/obelisk" --version)" = "$version"
    "$out/bin/obelisk" serve --help > /dev/null
    "$out/bin/obelisk" remote --help > /dev/null
    test -f "$out/lib/obelisk/dist/core/src/serve-writer-worker.js"
    test -f "$out/lib/obelisk/dist/core/src/query-worker.js"
    test -f "$out/lib/obelisk/dist/core/src/quickjs-runner.js"
    test -f "$out/lib/obelisk/dist/quickjs/quickjs-ng-wasmfile-release-sync/emscripten-module.wasm"
    test -f "$out/lib/obelisk/dist/quickjs/THIRD_PARTY_LICENSES.md"
    echo "return sql('SELECT COUNT(*) AS count FROM sessions')[0].count" > "$TMPDIR/query.mjs"
    test "$("$out/bin/obelisk" --query "$TMPDIR/query.mjs")" = 0
    "$out/bin/obelisk" trace view --export-static "$TMPDIR/viewer" --no-preload
    test -f "$TMPDIR/viewer/index.html"
    test -w "$TMPDIR/viewer/index.html"
    echo '{"session":{"usf":1,"id":"nix-check","harness":{"name":"test"},"turns":[]}}' > "$TMPDIR/sample.usf.json"
    "$out/bin/obelisk" trace view "$TMPDIR/sample.usf.json" --export-static "$TMPDIR/viewer-preload"
    test -f "$TMPDIR/viewer-preload/trace-preload.json"
    skillDir="$out/share/skills/obelisk/obelisk"
    cmp ${../packaging/skill-package.json} "$skillDir/package.json"
    cmp ${../skill-doc/SKILL.md} "$skillDir/SKILL.md"
    diff -r ${../skill-doc/references} "$skillDir/references"
    runHook postInstallCheck
  '';

  meta = {
    description = "Local Obelisk retrieval CLI for coding agents";
    homepage = "https://github.com/tommy0103/obelisk";
    license = lib.licenses.agpl3Only;
    mainProgram = "obelisk";
  };
}
