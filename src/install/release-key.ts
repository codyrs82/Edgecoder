// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * The minisign (Ed25519) public keys that sign agent releases: the same keys as RELEASE_PUBKEY /
 * RELEASE_PUBKEY_NEXT in deploy/install.sh and $ReleasePubKey / $ReleasePubKeyNext in
 * deploy/install.ps1 (tests/install/release-verify.test.ts checks they agree;
 * scripts/set-release-signing-key.sh rewrites all of them). `edgecoder-install update` checks every
 * release against these constants only: they are never fetched, and there is no environment or
 * flag override, so whoever can publish a GitHub release cannot also choose the key.
 *
 * RELEASE_PUBKEY is the current key. RELEASE_PUBKEY_NEXT is set only while a key is being rotated
 * in (`set-release-signing-key.sh --stage`, then `--promote`; docs/install.md, "Rotating the
 * release key") and is "" otherwise. A release signed by either is accepted.
 */
export const RELEASE_PUBKEY = "RWSpn4RH5/e5O8Qd9rasofZ9OVjMNPlvimRunFeWb0LEMylKCiS9kwgI"; // release-pubkey
export const RELEASE_PUBKEY_NEXT: string = "RWQNSr4ExXw4Gr1dW7VGnjM0uzxX42NZycpZeMVKgMcb8q5OCqojis9C"; // release-pubkey-next

/** Every trusted release key: the current one, then the next one during a rotation. */
export const RELEASE_PUBKEYS: readonly string[] = Object.freeze([RELEASE_PUBKEY, RELEASE_PUBKEY_NEXT].filter((k) => k !== ""));
