# Person-Centered Plan (PCP) Signature Form

A phone-friendly web form a person can open on their phone to sign an acknowledgment of their Person-Centered Plan (PCP) and crisis plan.

**This repository contains no client or patient information.** The form is blank. It does not send anything to a server.

## Live form

https://garnertom6-del.github.io/pcp-signature-form/

## How to use it

1. Open the link on a phone or computer.
2. Enter your full name, optionally the provider name, and the date (it starts as today and can be changed).
3. Draw a signature, or type your name and adopt a script-style signature.
4. Check the box agreeing to use an electronic signature.
5. Download the signed copy as JSON, download a picture of the signed page, print or save a PDF, or use Share to send the file back.

The JSON file includes the name, optional provider name, date, a PNG of the signature, the signature method, the time it was signed, the browser’s user agent, and a SHA-256 hash of the payload.

## Privacy

- No names, IDs, or provider data are built into this page.
- The form does not upload or store signatures on a server.
- The signed file stays on the device until the person downloads or shares it.

## Local testing

Open `index.html` in a browser. The form works without a network connection.

Use only obviously fake values when testing, such as `Test Client A` and `Test Provider LLC`.

## Files

- `index.html` — the complete form (styles and script are inline; no third-party scripts or trackers). A copy of the open-licensed Dancing Script font is embedded so typed signatures look consistent on phones.
