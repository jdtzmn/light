# The built package starts: `light --version` runs Pi through the wrapped Node, and `light ls` reaches a broker
# socket under the build's own directory.
{ runCommand, light }:

runCommand "light-smoke" { nativeBuildInputs = [ light ]; } ''
  export HOME=$PWD/home LIGHT_SOCKET=$PWD/light.sock
  mkdir -p $HOME
  light --version | tee version
  grep -F "light ${light.version}" version
  light ls
  touch $out
''
