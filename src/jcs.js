// RFC 8785 (JCS) minimal implementation — the same algorithm the APEX PSI
// offline verifier ships (apex-psi-verifier src/index.ts, rule R1), kept
// byte-for-byte in behaviour so a digest computed here is a digest the
// verifier recognises. Inputs always arrive via JSON.parse, so only
// JSON-safe values occur.
export function jcs(value) {
  if (value === null || typeof value === "number" || typeof value === "boolean")
    return JSON.stringify(value);
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(jcs).join(",")}]`;
  if (typeof value === "object") {
    const keys = Object.keys(value)
      .filter((k) => value[k] !== undefined)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${keys.map((k) => `${JSON.stringify(k)}:${jcs(value[k])}`).join(",")}}`;
  }
  throw new Error("JCS: unsupported value");
}
