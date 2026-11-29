// Redaction boundary for everything that can reach a tool result or a log line.
//
// Two tiers on purpose:
//   redactUrls      — credential-bearing URL fragments; safe on any string,
//                     including titles and prompts, because it only matches
//                     query parameters and Bearer headers.
//   redact          — adds the live connection token.
// There is no generic "long string" heuristic: it would mangle session titles.

const SECRET_PARAM = /([?&](?:tkn|token|connectionToken|access_token)=)[^&\s"'<>]+/gi;
const BEARER = /\bBearer\s+[^\s"',;)]+/gi;

export function redactUrls(text) {
  return String(text).replace(SECRET_PARAM, '$1<redacted>').replace(BEARER, 'Bearer <redacted>');
}

export function redact(text, secret) {
  let s = redactUrls(text);
  if (typeof secret === 'string' && secret.length >= 16) s = s.split(secret).join('<redacted>');
  return s;
}

export function assertNoSecret(text, secret, where) {
  if (typeof secret === 'string' && secret.length >= 16 && String(text).includes(secret)) {
    throw new Error(`connection token leaked into ${where}`);
  }
}
