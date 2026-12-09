# Person-Centered Plan (PCP) Signature Form

A phone-friendly web form a person can open on their phone to sign Section I of the official NC DMH/DD/SUS **Plan Signatures** page (1/1/2022 Version).

**This repository contains no client or patient information.** The form is blank. Date of birth, Medicaid ID, and record number are left empty for the care team to fill in. Sections II through IV are left blank for staff. Nothing is sent to a server.

## Live form

https://garnertom6-del.github.io/pcp-signature-form/

## How to use it

1. Open the link on a phone or computer.
2. Enter your full name and the date (it starts as today and can be changed).
3. Check the Section I boxes to agree with your plan and your choice of providers.
4. Say whether you are your own legally responsible person. If not, add that person’s printed name, relationship, signature, and date.
5. Draw a signature, or type a name and adopt a handwriting-style signature.
6. Check the box agreeing to use an electronic signature.
7. Tap **Download signed copy (PDF)** — this is the main file to send back — or Share. You can also download a picture of the page. An office proof file (JSON) is available at the bottom of the page.

The signed PDF is the official Plan Signatures page with the person’s name at the top in plain text, check marks, and — on each Section I signature row — the same signature on both the Signature line and the (Print Name) line, plus the date (MM/DD/YYYY, in the same slanted cursive hand as the signature, with digits kept clearly separate). Only Section I is filled in.

## Privacy

- No names, IDs, or provider data are built into this page.
- The form does not upload or store signatures on a server.
- The signed file stays on the device until the person downloads or shares it.

## Source of the blank page

The background is page 3 (Plan Signatures) of the public NCDHHS PCP Template, “NC DMH/DD/SUS PCP: (1/1/2022 Version),” from [https://www.ncdhhs.gov/pcp-template-blank/](https://www.ncdhhs.gov/pcp-template-blank/).

## Local testing

Serve this folder with a simple local web server and open the site in a browser. Use only obviously fake values when testing, such as `Test Client A` and `Test Provider LLC`.

## Files

- `index.html` — the form (styles and script are in the page)
- `pdf-lib.min.js` — local copy of pdf-lib (no CDN)
- `assets/plan-signatures-blank.pdf` — official blank Plan Signatures page
- `assets/plan-signatures-blank.png` — the same blank page, used to build the image download
- `assets/HomemadeApple-Regular.ttf` — open-licensed cursive font used for adopted signatures (SIL Open Font License; see `assets/OFL-HomemadeApple.txt`)
- `assets/PatrickHand-Regular.ttf` — open-licensed print handwriting font used for dates, so digits stay separate (SIL Open Font License; see `assets/OFL-PatrickHand.txt`)
