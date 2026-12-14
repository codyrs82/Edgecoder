/** localStorage, or null where it is missing or throws (tests, private windows, blocked site data). */
export function safeStorage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}
