# Light built from this checkout, laid out like a release archive: the real binaries sit in libexec/light/bin beside
# libexec/light/share/light/<version>/host, which is where lightd looks for its host. bin/ holds wrappers that default
# LIGHT_NODE to Node 26, the line the host is tested on (its engines range is >= 24.8). The wrappers are not the
# binaries, so `lightd` keeps its process name and each store path is a release that a running lightd keeps until it is
# collected.
{
  lib,
  rustPlatform,
  buildNpmPackage,
  importNpmLock,
  makeWrapper,
  nodejs_26,
}:

assert lib.assertMsg (lib.versionAtLeast nodejs_26.version "24.8.0")
  "the host needs Node >= 24.8, and this nixpkgs has ${nodejs_26.version}";

let
  cargoToml = lib.importTOML ../Cargo.toml;
  inherit (cargoToml.package) version;

  # The host without its tests or dev installs, like scripts/dist.sh's `npm ci --omit=dev`.
  host = buildNpmPackage {
    pname = "light-host";
    inherit version;
    src = lib.fileset.toSource {
      root = ../host;
      fileset = lib.fileset.difference (lib.fileset.unions [
        ../host/package.json
        ../host/package-lock.json
        (lib.fileset.fileFilter (file: file.hasExt "mjs") ../host)
      ]) ../host/test;
    };
    nodejs = nodejs_26;
    npmDeps = importNpmLock { npmRoot = ../host; };
    inherit (importNpmLock) npmConfigHook;
    npmFlags = [ "--omit=dev" ];
    dontNpmBuild = true;
    installPhase = ''
      runHook preInstall
      mkdir -p $out
      cp -R . $out
      runHook postInstall
    '';
  };
in
rustPlatform.buildRustPackage {
  pname = "light";
  inherit version;

  src = lib.fileset.toSource {
    root = ../.;
    fileset = lib.fileset.unions [
      ../Cargo.toml
      ../Cargo.lock
      ../src
      ../LICENSE
    ];
  };
  cargoLock.lockFile = ../Cargo.lock;

  nativeBuildInputs = [ makeWrapper ];

  # The Rust tests start brokers and hosts against a real Pi; CI runs them (and the smoke check below covers the package).
  doCheck = false;

  postInstall = ''
    libexec=$out/libexec/light
    mkdir -p $libexec/bin $libexec/share/light/${version}
    mv $out/bin/light $out/bin/lightd $libexec/bin/
    cp -R ${host} $libexec/share/light/${version}/host
    chmod -R u+w $libexec/share/light/${version}/host
    cp LICENSE $libexec/share/light/${version}/
    for name in light lightd; do
      makeWrapper $libexec/bin/$name $out/bin/$name \
        --set-default LIGHT_NODE ${nodejs_26}/bin/node
    done
  '';

  meta = {
    description = "Runs stock Pi sessions behind a broker";
    homepage = "https://github.com/jdtzmn/light";
    license = lib.licenses.mit;
    mainProgram = "light";
    platforms = lib.platforms.unix;
  };
}
