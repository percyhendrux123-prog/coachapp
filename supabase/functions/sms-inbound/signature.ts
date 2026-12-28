// Twilio request signature (X-Twilio-Signature): base64(HMAC-SHA1(auth token, URL + every POST
// field sorted by name, each written as name then value)). Without this check anyone could
// post a STOP, or a START, in another person's name.
export async function twilioSignature(authToken: string, url: string, params: [string, string][]): Promise<string> {
  const data = url + [...params]
    .sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0))
    .map(([k, v]) => k + v).join("");
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(authToken), { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(data)));
  return btoa(String.fromCharCode(...mac));
}

// Compares every character, so the time taken says nothing about how close a guess was.
export function sameSignature(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
