// scripts/lib/mail-body.mjs
//
// Reading a MailHog message back as the text the mailer actually wrote.
//
// This exists as its own module for one reason: the decoding it does used to
// live inline inside scripts/qa-e2e.mjs, where nothing could reach it, and it
// was wrong in a way that only showed up about one run in eight.
//
// The bug. The old code decoded every body as quoted-printable
// unconditionally, on the belief that "MailHog stores quoted-printable".
// MailHog stores whatever it was handed. backend/internal/auth/mailer.go's
// buildMessage writes a bare `Content-Type: text/plain; charset=utf-8` with
// no Content-Transfer-Encoding at all and hands the bytes to smtp.SendMail,
// so the stored body is plain 7-bit text and there is nothing to decode.
// Running the decoder over it anyway is not a no-op: `=XX` is a valid
// quoted-printable escape, and a magic-link URL ends `?token=<base64url>`.
// When the token happened to begin with two hex digits — 22 of the 64
// base64url characters are hex digits, so (22/64)^2 ≈ 11.8% of the time —
// `=<two hex digits>` was eaten and replaced by a single byte, the `token=`
// separator vanished with it, and the link no longer matched. S2 failed, no
// session was stored, and the twenty-two scenarios that need one failed
// behind it. The suite reported a broken product; the product was fine.
//
// A gate on the declared encoding is the fix, rather than deleting the
// decoding outright: if the mailer ever starts encoding its bodies, the
// header will say so and this will do the right thing. What it will not do
// is decode something that was never encoded.

/** Case-insensitive header lookup over MailHog's `Content.Headers` map. */
function headerValues(message, name) {
  const headers = message?.Content?.Headers ?? {}
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name.toLowerCase())
  return key ? headers[key] ?? [] : []
}

/** True when the message declares a quoted-printable transfer encoding. */
export function isQuotedPrintable(message) {
  return headerValues(message, 'Content-Transfer-Encoding').some(
    (value) => String(value).trim().toLowerCase() === 'quoted-printable',
  )
}

/**
 * Undo quoted-printable: soft line breaks first, then `=XX` escapes. Only
 * ever call this on a body that declares the encoding — see the note above.
 */
export function decodeQuotedPrintable(body) {
  return body
    .replace(/=\r?\n/g, '')
    .replace(/=([0-9A-Fa-f]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
}

/**
 * The body of a MailHog message (one item from `/api/v2/messages`) as text,
 * decoded only if the message says it was encoded.
 */
export function bodyOf(message) {
  const body = message?.Content?.Body ?? ''
  return isQuotedPrintable(message) ? decodeQuotedPrintable(body) : body
}
