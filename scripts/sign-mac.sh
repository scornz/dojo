#!/bin/sh
# Signs the Mac binaries named as arguments with the Developer ID certificate in MACOS_CERT_P12
# (base64) and MACOS_CERT_PASSWORD. macOS checks a privacy grant, such as Screen Recording, against
# the binary's designated requirement. Signed this way, that is the identifier dojo and the
# certificate's team, which every release keeps, so a grant survives updates. The ad-hoc signature
# compile.mjs writes has a hash of the build as its requirement instead.
#
# There is no hardened runtime. The installer and the updater download with tools that don't
# quarantine, so dojo needs no notarization, and Bun's JIT would need entitlements under it.
set -eu
: "${MACOS_CERT_P12:?Set MACOS_CERT_P12 to the base64 Developer ID certificate.}"
: "${MACOS_CERT_PASSWORD:?Set MACOS_CERT_PASSWORD to the certificate password.}"
work="$(mktemp -d)"
keychain="$work/signing.keychain-db"
security list-keychains -d user > "$work/searched"
cleanup() {
  xargs security list-keychains -d user -s < "$work/searched"
  security delete-keychain "$keychain" 2> /dev/null || :
  rm -rf "$work"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP
password="$(uuidgen)"
security create-keychain -p "$password" "$keychain"
security set-keychain-settings -lut 3600 "$keychain"
security unlock-keychain -p "$password" "$keychain"
printf '%s' "$MACOS_CERT_P12" | base64 --decode > "$work/cert.p12"
security import "$work/cert.p12" -k "$keychain" -f pkcs12 -P "$MACOS_CERT_PASSWORD" \
  -T /usr/bin/codesign > /dev/null
security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$password" "$keychain" \
  > /dev/null
# codesign looks up the certificate's chain in the search list.
xargs security list-keychains -d user -s "$keychain" < "$work/searched"
# A trusted identity is listed twice, as matching and as valid.
identity="$(security find-identity -p codesigning "$keychain" | awk '$1 == "1)" { print $2; exit }')"
[ -n "$identity" ] || { echo 'MACOS_CERT_P12 holds no code signing identity.' >&2; exit 1; }
for binary; do
  codesign --force --sign "$identity" --keychain "$keychain" --identifier dojo --timestamp \
    "$binary"
done
