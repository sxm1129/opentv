#!/usr/bin/env bash
# Create (once) and reuse a local self-signed Code Signing certificate in its own keychain
# so macOS TCC (Accessibility, Screen Recording, Microphone) ties grants to a stable
# designated requirement (identifier + certificate) instead of a volatile ad-hoc CDHash.
set -euo pipefail

BRAND_JSON="$(cd "$(dirname "$0")/../../shared" && pwd)/brand.json"
BUNDLE="$(node -p 'require(process.argv[1]).internal.macBundleBaseName' "$BRAND_JSON")"
APP_PATH="${1:?Usage: local-sign.sh /path/to/$BUNDLE.app /path/to/entitlements.plist}"
ENTITLEMENTS="${2:?Usage: local-sign.sh /path/to/$BUNDLE.app /path/to/entitlements.plist}"

NAME="OpenDesign TV Local Signing" # brand-compat: TCC grants depend on the original certificate.
KC="$HOME/Library/Keychains/opentv-local-signing.keychain-db"
SUPPORT="$HOME/Library/Application Support/OpenTV"
PASSFILE="$SUPPORT/local-signing.pass"

find_sha1() {
  security find-certificate -c "$NAME" -Z "$KC" 2>/dev/null | awk '/SHA-1/{print $3; exit}'
}

SHA1=""
if [[ -e "$KC" ]]; then
  if [[ ! -f "$PASSFILE" ]]; then
    echo "Local signing keychain password is missing. Restore it to preserve TCC permissions." >&2
    exit 1
  fi
  security unlock-keychain -p "$(cat "$PASSFILE")" "$KC"
  if ! SHA1="$(find_sha1)" || [[ -z "$SHA1" ]]; then
    echo "Cannot find the local signing identity. Refusing to replace the existing keychain." >&2
    exit 1
  fi
else
  WORK="$(mktemp -d)"
  trap 'rm -rf "$WORK"' EXIT
  cat > "$WORK/cs.cnf" <<EOF
[req]
distinguished_name=dn
x509_extensions=ext
prompt=no
[dn]
CN=$NAME
[ext]
basicConstraints=critical,CA:false
keyUsage=critical,digitalSignature
extendedKeyUsage=critical,codeSigning
EOF
  openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -config "$WORK/cs.cnf" \
    -keyout "$WORK/key.pem" -out "$WORK/cert.pem" 2>/dev/null
  P12PASS="$(openssl rand -hex 16)"
  openssl pkcs12 -export -legacy -inkey "$WORK/key.pem" -in "$WORK/cert.pem" -name "$NAME" \
    -out "$WORK/id.p12" -passout "pass:$P12PASS" 2>/dev/null \
    || openssl pkcs12 -export -inkey "$WORK/key.pem" -in "$WORK/cert.pem" -name "$NAME" \
    -out "$WORK/id.p12" -passout "pass:$P12PASS" 2>/dev/null

  mkdir -p "$SUPPORT"
  ( umask 077; openssl rand -hex 24 > "$PASSFILE" )
  KCPASS="$(cat "$PASSFILE")"
  security create-keychain -p "$KCPASS" "$KC"
  security set-keychain-settings "$KC"
  security unlock-keychain -p "$KCPASS" "$KC"
  security import "$WORK/id.p12" -k "$KC" -P "$P12PASS" -T /usr/bin/codesign >/dev/null
  security set-key-partition-list -S apple-tool:,apple: -s -k "$KCPASS" "$KC" >/dev/null
  SHA1="$(find_sha1)"
fi

echo "Signing with stable local identity: $SHA1"
OLD_KCS_RAW="$(security list-keychains -d user)"
OLD_KCS=()
while IFS= read -r line || [[ -n "$line" ]]; do
  line="${line#"${line%%[! $'\t\r']*}"}"
  line="${line%"${line##*[! $'\t\r']}"}"
  if [[ "$line" == \"*\" && ${#line} -ge 2 ]]; then
    line="${line#\"}"
    line="${line%\"}"
  fi
  if [[ -n "$line" ]]; then
    OLD_KCS+=("$line")
  fi
done <<< "$OLD_KCS_RAW"
restore_kcs() {
  if [[ ${#OLD_KCS[@]} -gt 0 ]]; then
    security list-keychains -d user -s ${OLD_KCS[@]+"${OLD_KCS[@]}"} >/dev/null 2>&1 || true
  fi
}
trap restore_kcs EXIT
# Temporarily add custom keychain to search list so codesign locates the identity.
security list-keychains -d user -s ${OLD_KCS[@]+"${OLD_KCS[@]}"} "$KC"
codesign --force --deep --keychain "$KC" --timestamp=none --sign "$SHA1" --entitlements "$ENTITLEMENTS" "$APP_PATH"
codesign -dr - "$APP_PATH" 2>&1 | head -n 4
