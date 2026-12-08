#!/usr/bin/env bash
# Builds the programs as SBPF v2 into target/litesvm for the LiteSVM integration tests.
# LiteSVM 0.6 (the last line that shares Solana 2.x crates with Anchor 0.31) can't load SBPF v3,
# which is what `anchor build` now produces for deployment.
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p target/litesvm
# Perps and Swing take the tests' relay key (feature test-relayer) in place of Kora's.
for p in gusdc feed; do
  cargo-build-sbf --manifest-path "programs/$p/Cargo.toml" --arch v2 --sbf-out-dir target/litesvm
done
for p in swing perps; do
  cargo-build-sbf --manifest-path "programs/$p/Cargo.toml" --arch v2 --sbf-out-dir target/litesvm --features test-relayer
done
rm -f target/litesvm/*-keypair.json
