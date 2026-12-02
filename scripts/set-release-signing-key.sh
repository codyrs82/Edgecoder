#!/usr/bin/env bash
# scripts/set-release-signing-key.sh — create the Ed25519 (minisign) key that signs agent
# releases, store the private half as a secret in the agent-release environment (EC-02), and pin the public half in the
# installers, the updater and the docs.
#
#   bash scripts/set-release-signing-key.sh                    # first key (AGENT_RELEASE_SIGNING_KEY)
#   bash scripts/set-release-signing-key.sh --stage            # rotation 1: add a NEXT key
#   bash scripts/set-release-signing-key.sh --stage --pubkey K # rotation 1, NEXT secret already set
#   bash scripts/set-release-signing-key.sh --promote          # rotation 2: NEXT becomes the only key
#   bash scripts/set-release-signing-key.sh --rotate           # emergency: replace the key at once
#   ... --backup FILE                                          # also keep a copy of a new private key
#
# Rotating without breaking installs (docs/install.md, "Rotating the release key"):
#   1. --stage generates a key, stores it as the AGENT_RELEASE_SIGNING_KEY_NEXT secret of the
#      agent-release environment and pins its public half as the NEXT key next to the current
#      one. Installers and `edgecoder-install update` then accept a release signed by either.
#      Releases are still signed with the current key. Ship this as an agent release and wait
#      for installs to update.
#   2. --promote pins NEXT as the only key. In the same PR, switch
#      .github/workflows/agent-release.yml to sign with AGENT_RELEASE_SIGNING_KEY_NEXT; after it
#      ships, delete the old AGENT_RELEASE_SIGNING_KEY secret.
# --rotate replaces the current key outright: installs from before it reject every newer release.
#
# A new private key is generated in memory by Node and piped straight into `gh secret set`; it is
# never written to disk, printed, or kept in shell history (unless you pass --backup, which
# writes it mode 0600 to a path outside this repository).
#
# Then: review and commit the files it changed (deploy/install.sh, deploy/install.ps1,
# src/install/release-key.ts, docs/install.md), merge, and tag a release: git tag agent-v1.0.0 && git push origin agent-v1.0.0
# (.github/workflows/agent-release.yml builds, signs and publishes it). See docs/install.md.
# Needs: node 22+, and `gh` signed in with admin access to the repo (not for --promote or --pubkey).
set -euo pipefail

REPO="${EDGECODER_REPO:-codyrs82/Edgecoder}"
SECRET=AGENT_RELEASE_SIGNING_KEY
NEXT_SECRET=AGENT_RELEASE_SIGNING_KEY_NEXT
NEXT_ENV=agent-release
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MODE=init BACKUP="" PUBKEY_ARG=""
while [ $# -gt 0 ]; do
  case "$1" in
    --rotate) MODE=rotate; shift ;;
    --stage) MODE=stage; shift ;;
    --promote) MODE=promote; shift ;;
    --pubkey) PUBKEY_ARG="${2:?--pubkey needs a minisign public key}"; shift 2 ;;
    --backup) BACKUP="${2:?--backup needs a file}"; shift 2 ;;
    *) echo "unknown option $1" >&2; exit 1 ;;
  esac
done
[ -z "$PUBKEY_ARG" ] || [ "$MODE" = stage ] || { echo "--pubkey only goes with --stage."; exit 1; }
[ -z "$BACKUP" ] || { [ "$MODE" != promote ] && [ -z "$PUBKEY_ARG" ]; } || { echo "--backup only goes with a new key."; exit 1; }

command -v node >/dev/null || { echo "Install Node.js 22+ first."; exit 1; }

# The keys pinned now (src/install/release-key.ts; the pin-consistency tests keep the rest equal).
pinned() { node -e 'const m=new RegExp(`^export const ${process.argv[2]}(?:: string)? = "([^"]*)"; // `,"m").exec(require("fs").readFileSync(process.argv[1],"utf8"));if(!m)process.exit(1);process.stdout.write(m[1])' "$ROOT/src/install/release-key.ts" "$1"; }
CUR_PUB="$(pinned RELEASE_PUBKEY)"
NEXT_PUB="$(pinned RELEASE_PUBKEY_NEXT)"

case "$MODE" in
  stage) [ -z "$NEXT_PUB" ] || { echo "A NEXT key is already pinned ($NEXT_PUB). Run --promote, or remove it first."; exit 1; } ;;
  promote) [ -n "$NEXT_PUB" ] || { echo "No NEXT key is pinned. Run --stage first."; exit 1; } ;;
  *) [ -z "$NEXT_PUB" ] || { echo "A key rotation is in progress (NEXT key pinned). Finish it with --promote."; exit 1; } ;;
esac

NEW_PUB=""
if [ "$MODE" = promote ]; then
  :
elif [ -n "$PUBKEY_ARG" ]; then
  NEW_PUB="$PUBKEY_ARG"
else
  command -v gh >/dev/null || { echo "Install the GitHub CLI (brew install gh) and run gh auth login."; exit 1; }
  if [ "$MODE" = stage ]; then
    if gh secret list --repo "$REPO" --env "$NEXT_ENV" | awk '{print $1}' | grep -qx "$NEXT_SECRET"; then
      echo "$NEXT_SECRET is already set in the $NEXT_ENV environment of $REPO. To pin that key, pass"
      echo "--pubkey <its public key>; to replace it, delete the secret first."
      exit 1
    fi
  elif gh secret list --repo "$REPO" --env "$NEXT_ENV" | awk '{print $1}' | grep -qx "$SECRET" && [ "$MODE" != rotate ]; then
    echo "$SECRET is already set on $REPO. Use --stage to rotate it without breaking installs, or"
    echo "--rotate to replace it at once (installers pinning the old key will reject newer releases)."
    exit 1
  fi
  if [ -n "$BACKUP" ]; then
    case "$(cd "$(dirname "$BACKUP")" 2>/dev/null && pwd)/" in
      "$ROOT"/*) echo "--backup must be outside the repository ($ROOT)."; exit 1 ;;
    esac
    [ ! -e "$BACKUP" ] || { echo "$BACKUP already exists."; exit 1; }
  fi

  KEY_JSON="$(node "$ROOT/scripts/release/minisign.mjs" keygen)"
  field() { printf '%s' "$KEY_JSON" | node -e 'let s="";process.stdin.on("data",(d)=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s)[process.argv[1]]))' "$1"; }
  NEW_PUB="$(field publicKey)"
  if [ "$MODE" = stage ]; then
    field secretKeyPem | gh secret set "$NEXT_SECRET" --env "$NEXT_ENV" --repo "$REPO"
  else
    field secretKeyPem | gh secret set "$SECRET" --env "$NEXT_ENV" --repo "$REPO"
  fi
  if [ -n "$BACKUP" ]; then
    (umask 077 && field secretKeyPem > "$BACKUP")
    echo "Private key backup: $BACKUP (mode 0600). Keep it offline."
  fi
  unset KEY_JSON
fi

case "$MODE" in
  stage) CUR="$CUR_PUB" NEXT="$NEW_PUB" ;;
  promote) CUR="$NEXT_PUB" NEXT="" ;;
  *) CUR="$NEW_PUB" NEXT="" ;;
esac

# Pin the keys (current, and NEXT or "") in both installers, the updater and the docs.
node - "$ROOT" "$CUR" "$NEXT" <<'NODE'
const fs = require("fs"), path = require("path"), crypto = require("crypto");
const [root, cur, next] = process.argv.slice(2);
// minisign key ID: bytes 2..10 of the public key, printed as a little-endian u64 in upper-case hex.
const idOf = (pub) => {
  const pk = Buffer.from(pub, "base64");
  if (pk.length !== 42 || pk.toString("latin1", 0, 2) !== "Ed") { console.error(`not a minisign Ed25519 public key: ${pub}`); process.exit(1); }
  return Buffer.from(pk.subarray(2, 10)).reverse().toString("hex").toUpperCase();
};
const block = (pub) => `\`\`\`\nuntrusted comment: minisign public key ${idOf(pub)}\n${pub}\n\`\`\`\n\nKey ID: \`${idOf(pub)}\``;
if (next && idOf(next) === idOf(cur)) { console.error("the NEXT key has the same key ID as the current key"); process.exit(1); }
const edits = [
  ["deploy/install.sh", /^RELEASE_PUBKEY="[^"]*" # release-pubkey(?=\r?$)/m, `RELEASE_PUBKEY="${cur}" # release-pubkey`],
  ["deploy/install.sh", /^RELEASE_PUBKEY_NEXT="[^"]*" # release-pubkey-next(?=\r?$)/m, `RELEASE_PUBKEY_NEXT="${next}" # release-pubkey-next`],
  // install.ps1 is checked out with CRLF line endings (.gitattributes); the lookahead keeps the \r.
  ["deploy/install.ps1", /^\$ReleasePubKey = '[^']*' # release-pubkey(?=\r?$)/m, `$ReleasePubKey = '${cur}' # release-pubkey`],
  ["deploy/install.ps1", /^\$ReleasePubKeyNext = '[^']*' # release-pubkey-next(?=\r?$)/m, `$ReleasePubKeyNext = '${next}' # release-pubkey-next`],
  // What `edgecoder-install update` checks releases against (shipped in the agent tarball).
  ["src/install/release-key.ts", /^export const RELEASE_PUBKEY = "[^"]*"; \/\/ release-pubkey(?=\r?$)/m, `export const RELEASE_PUBKEY = "${cur}"; // release-pubkey`],
  ["src/install/release-key.ts", /^export const RELEASE_PUBKEY_NEXT: string = "[^"]*"; \/\/ release-pubkey-next(?=\r?$)/m, `export const RELEASE_PUBKEY_NEXT: string = "${next}"; // release-pubkey-next`],
  ["docs/install.md", /<!-- release-pubkey -->[\s\S]*?<!-- \/release-pubkey -->/, `<!-- release-pubkey -->\n${block(cur)}\n<!-- /release-pubkey -->`],
  ["docs/install.md", /<!-- release-pubkey-next -->[\s\S]*?<!-- \/release-pubkey-next -->/, `<!-- release-pubkey-next -->\n${next ? block(next) : "None: no key rotation is in progress."}\n<!-- /release-pubkey-next -->`]
];
for (const [rel, re, text] of edits) {
  const file = path.join(root, rel);
  const before = fs.readFileSync(file, "utf8");
  if (!re.test(before)) { console.error(`could not find the release key marker ${re} in ${rel}`); process.exit(1); }
  fs.writeFileSync(file, before.replace(re, () => text));
}
NODE

echo
echo "Pinned in deploy/install.sh, deploy/install.ps1, src/install/release-key.ts and docs/install.md:"
echo "  current: $CUR"
[ -z "$NEXT" ] || echo "  next:    $NEXT"
case "$MODE" in
  stage)
    echo "Releases are still signed with $SECRET. Commit, merge and ship an agent release; once"
    echo "installs have updated, run --promote (docs/install.md, \"Rotating the release key\")." ;;
  promote)
    echo "In the same PR, make .github/workflows/agent-release.yml sign with $NEXT_SECRET. After that"
    echo "release ships: gh secret delete $SECRET --repo $REPO" ;;
  *)
    echo "Review and commit them, then tag a release: git tag agent-v1.0.0 && git push origin agent-v1.0.0" ;;
esac
