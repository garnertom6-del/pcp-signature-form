# Person-Centered Plan (PCP) Signature Form

A phone-friendly web form for signing the official NC DMH/DD/SUS **Plan Signatures** page (1/1/2022 Version).

**This repository contains no client or patient information.** The bundled page is a blank form. Anything left empty on the form stays blank on the PDF. Nothing is sent to a server, and the page does not save what you type.

## Live form

https://garnertom6-del.github.io/pcp-signature-form/

## How to use it

1. Open the link on a phone or computer. Choose Client signs (Section I), QP finishes (Section II), or Send link to client.
2. Send link asks Text, Email, or Both, then Send from. Agency Quo line is the default: copy the message, open Quo at the inbox, pick the provider’s line, and paste. My phone opens one text or one email at a time. Both shows “1. Send text” and “2. Send email” as separate taps, plus Open in Gmail and Open in Outlook. The full link sits on the same line as the message, after a space, so a text app does not drop it. Copy link copies that address. Nothing is sent until you press Send in the other app. The client’s number and email are not saved and are not put in the link. An optional agency Quo number can be added as `?reply=` so the client’s text reply is addressed to that business line. On GitHub Pages the link uses the Pages address. On a commit preview it uses that preview address.
3. The client signs Section I only: name (Print Name), finger signature or a handwriting style, and today’s date in that style. Send back opens the phone share sheet with the PDF attached when the phone allows it. Otherwise the PDF downloads and a text or email opens with the words “Signed PCP signatures page attached.” and no link.
4. The QP opens that PDF in the browser, adds the optional header lines, and signs Section II. The client’s Section I is left as signed. A file that is not this page’s Plan Signatures PDF is turned away.
5. Header lines the QP leaves empty stay blank. The client’s style covers the person receiving services and, when needed, the legally responsible person. The QP picks a separate style. Adopted signatures end on the last letter. Time next to a date stays off unless that signer turns it on.

The signed PDF is the official Plan Signatures page. Section I keeps the person’s signature on the Signature line. The (Print Name) line is a separate handwritten print style (not the cursive signature and not a typed font), and the date is drawn with the same pen as the signature. Section II, when included, puts that signature on the line labeled “(Person responsible for the PCP),” the agency name on its line, and a matching date. Sections III and IV stay blank. The I/DD services box is never selected.

Create a new form when the client is signing Section I. Sign a current PCP form when the QP is opening the PDF the client already signed. The provider list can be picked or typed. On Send link, leave “Include name, date of birth, Medicaid ID, record number, and provider in the link” off for a text message. Turn it on only to pre-fill those header lines. They travel in the `#` fragment, which is not sent to the server, and the page removes the fragment after reading it. `?for=client` and `?reply=` stay in the query string.

## Privacy

- No names, IDs, or provider data are built into this page.
- The form does not upload, log, or store what you type. There is no account and no saved draft.
- The signed file stays on the device until you download or share it.

## Source of the blank page

The background is the Plan Signatures page of the public NCDHHS PCP template, “NC DMH/DD/SUS PCP: (1/1/2022 Version),” from [https://www.ncdhhs.gov/pcp-template-blank/](https://www.ncdhhs.gov/pcp-template-blank/). A copy of that blank page is bundled in this repository. It contains no client data.

## Local testing

Serve this folder with a simple local web server and open the site in a browser. Use only obviously fake values when testing, such as `Jane Example` and `Example Care Agency`. Check the text and email links with `node --test link-messages.test.js`.

## Files

- `index.html` — the form (styles and script are in the page)
- `pdf-lib.min.js` — local copy of pdf-lib (no CDN)
- `assets/plan-signatures-blank.pdf` — official blank Plan Signatures page
- `assets/plan-signatures-blank.png` — the same blank page, used to build the image download
- `assets/HomemadeApple-Regular.ttf`, `GreatVibes-Regular.ttf`, `Allura-Regular.ttf`, `Sacramento-Regular.ttf`, `AlexBrush-Regular.ttf`, `MrDafoe-Regular.ttf`, `Arizonia-Regular.ttf` — open-licensed handwriting fonts for the signature styles (SIL Open Font License; see `assets/OFL-HomemadeApple.txt` and `assets/OFL-signature-fonts.txt`)
- `assets/PatrickHand-Regular.ttf` — open-licensed handwriting font kept with its license (`assets/OFL-PatrickHand.txt`)
