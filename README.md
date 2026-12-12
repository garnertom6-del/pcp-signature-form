# Person-Centered Plan (PCP) Signature Form

A phone-friendly web form for signing the official NC DMH/DD/SUS **Plan Signatures** page (1/1/2022 Version).

**This repository contains no client or patient information.** The bundled page is a blank form. Anything left empty on the form stays blank on the PDF. Nothing is sent to a server, and the page does not save what you type.

## Live form

https://garnertom6-del.github.io/pcp-signature-form/

## How to use it

1. Open the link on a phone or computer.
2. Optionally enter the name, date of birth, Medicaid ID, and record number that should appear on the top line. Leave any of them empty and that spot stays blank.
3. Pick a signature style. Your signature and the legally responsible person’s signature and dates use it. The person responsible for the PCP has a separate style, which starts different and stays different unless you choose the same one on purpose. Adopted signatures end on the last letter. The font’s trailing swash is trimmed off, on the style samples and on the page.
4. Enter the date (it starts as today and can be changed). Time next to a date is off unless you turn it on for that signer. Turning it on fills the current time, and you can change it.
5. Check the Section I boxes to agree with the plan and the choice of providers.
6. Say whether you are your own legally responsible person. If not, add that person’s name, relationship, signature, and date.
7. Draw a signature, or type a name and adopt one in the style you picked. On Section I, that same signature is placed on both the Signature line and the (Print Name) line.
8. Optionally add Section II: the person responsible for the PCP can draw or adopt a signature, add a date, and type the case management agency.
9. Check the box agreeing to use an electronic signature.
10. Tap **Download signed copy (PDF)** — this is the main file to send back — or Share. You can also download a picture of the page. An office proof file (JSON) is available at the bottom of the page.

The signed PDF is the official Plan Signatures page. Section I keeps the person’s signature on the Signature line and the (Print Name) line, with a slanted cursive date in the chosen style. Section II, when included, puts that signature on the line labeled “(Person responsible for the PCP),” the agency name on its line, and a matching cursive date. Sections III and IV stay blank. The I/DD services box is never selected.

## Privacy

- No names, IDs, or provider data are built into this page.
- The form does not upload, log, or store what you type. There is no account and no saved draft.
- The signed file stays on the device until you download or share it.

## Source of the blank page

The background is the Plan Signatures page of the public NCDHHS PCP template, “NC DMH/DD/SUS PCP: (1/1/2022 Version),” from [https://www.ncdhhs.gov/pcp-template-blank/](https://www.ncdhhs.gov/pcp-template-blank/). A copy of that blank page is bundled in this repository. It contains no client data.

## Local testing

Serve this folder with a simple local web server and open the site in a browser. Use only obviously fake values when testing, such as `Jane Example` and `Example Care Agency`.

## Files

- `index.html` — the form (styles and script are in the page)
- `pdf-lib.min.js` — local copy of pdf-lib (no CDN)
- `assets/plan-signatures-blank.pdf` — official blank Plan Signatures page
- `assets/plan-signatures-blank.png` — the same blank page, used to build the image download
- `assets/HomemadeApple-Regular.ttf`, `GreatVibes-Regular.ttf`, `Allura-Regular.ttf`, `Sacramento-Regular.ttf`, `AlexBrush-Regular.ttf`, `MrDafoe-Regular.ttf`, `Arizonia-Regular.ttf` — open-licensed handwriting fonts for the signature styles (SIL Open Font License; see `assets/OFL-HomemadeApple.txt` and `assets/OFL-signature-fonts.txt`)
- `assets/PatrickHand-Regular.ttf` — open-licensed handwriting font kept with its license (`assets/OFL-PatrickHand.txt`)
