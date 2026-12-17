# Person-Centered Plan (PCP) Signature Form

A phone-friendly web form a person can open on their phone to sign the official NC DMH/DD/SUS **Plan Signatures** page (1/1/2022 Version).

**This repository contains no client or patient information.** The form is blank. Date of birth, Medicaid ID, and record number are left empty for the care team to fill in. Sections II through IV are left blank for staff. Nothing is sent to a server.

## Live form

https://garnertom6-del.github.io/pcp-signature-form/

## How to use it

1. Choose **Create a new PCP signature form** or **Sign a current PCP form** (upload the Plan Signatures PDF). An upload keeps what is already on the file. Empty boxes stay empty.
2. Choose a provider from the list, or choose **Other (type in)...** and type the agency name. That name is written on the Case Management Agency line.
3. Optionally fill Name, date of birth, Medicaid ID, and record number. Anything left blank stays blank on the page.
4. To send the page to a client, copy the client link. Leave **Include name, date of birth, Medicaid ID, record number, and provider in the link** off for a text message. Turn it on only when you want the page to open with those header fields already filled. They travel in the link fragment (after `#`), which the browser does not send to the server, and the page removes the fragment from the address bar after reading it. `?for=client` and `?reply=` stay in the query string.
5. Pick a signature pen or draw. The date is drawn with that same pen. Pick a handwritten **print** style for the print-name line (or draw the printed name). Print styles are hand-lettered, not cursive and not a typed font.
6. Check the Section I boxes, say whether you are your own legally responsible person, and agree to the electronic signature.
7. Staff can also sign Section II as the QP. The QP date uses the QP’s pen.
8. Tap **Download signed copy (PDF)**. **Download pre-filled PDF** writes only the header and agency, with signature lines left open.

The I/DD services box is never checked.

## Local testing

```
npm install
npm test
```

Tests use the system Chrome browser. Use only fake values such as `Alex Sample`. Do not put real names, Medicaid IDs, or dates of birth in the repository.

## Privacy

- No client names, dates of birth, Medicaid IDs, or record numbers are built into this page.
- The provider list is a set of agency names used to fill the case management line. Nothing typed into the form is uploaded or stored on a server.
- Header details in a client link stay in the `#` fragment. The page strips that fragment after reading it. `?for=client` and `?reply=` are ordinary query parameters and do not carry those header details.
- The signed file stays on the device until the person downloads or shares it.

## Source of the blank page

The background is page 3 (Plan Signatures) of the public NCDHHS PCP Template, “NC DMH/DD/SUS PCP: (1/1/2022 Version),” from [https://www.ncdhhs.gov/pcp-template-blank/](https://www.ncdhhs.gov/pcp-template-blank/).

Serve this folder with a simple local web server and open the site in a browser.

## Files

- `index.html` — the form
- `pcp-form.js` — handwriting, dates, provider list, link builder, PDF stamping
- `pcp-ui.js` — page behavior
- `pdf-lib.min.js` — local copy of pdf-lib (no CDN)
- `assets/plan-signatures-blank.pdf` — official blank Plan Signatures page
- `assets/plan-signatures-blank.png` — the same blank page, used to build the image download
- `assets/fonts/` — open-licensed handwriting fonts (SIL Open Font License; see each `OFL-*.txt`)
- `tests/pure.js` and `tests/run.js` — unit and browser checks
