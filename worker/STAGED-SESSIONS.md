# Staged sessions ("Ready to Send" queue)

SF Eligibility pre-fills a PCP signature form and **stages** it. Staging stores the
session and nothing else. Each staged session waits in the queue until Tom or staff
explicitly release it with the **send** action.

All examples below use synthetic data.

## The guarantee

- **Staging never sends anything.** `POST /api/staff/staged-sessions` makes no SMS
  provider call, no SMS relay call and no email, whatever phone numbers or email
  address it is given, and whether or not `SMS_ENABLED` is on.
- **A staged link does not work.** While the status is `staged`, every public route
  answers `404` for its token, exactly like an unknown token:
  `GET /api/sessions/:token`, `.../pdf`, `POST .../client-submit`, `.../complete`,
  `.../complete-np` and `.../sms`. The prefill is not readable, even with a leaked token.
- **No automatic reminders, ever.** A session that began staged never has an
  automatic reminder scheduled: not while staged, not after release, not after a
  manual reminder, a pause/resume, or the client's or QP's signature. The hourly
  cron skips it and the session's own Durable Object refuses an automatic reminder
  for it. While it is still staged the staff reminder endpoint refuses it too
  (`409`, code `staged`). After release, staff may still send a reminder by hand
  (`POST /api/staff/sessions/:token/remind`).
- **Only `send` releases it**, and `send` texts the client only when the request
  says `"sendSms": true` *and* server texting is on. That text is sent at most once
  for the life of the link; the send endpoint has no "send again". The Worker never
  sends email.
- What is the same as for ordinary links, when Quo texting is on (`SMS_ENABLED`
  is `"true"` and `QUO_API_KEY` is set; texts leave from `QUO_FROM_NUMBER`, never
  through the relay):
  - When the client presses Submit, the next signer (the QP, if a `qpPhone` was
    stored) is texted the Section II link once, and the **notify number** is told
    once that the client signed Section I, with the QP link so it can be forwarded.
    That second text is sent only after the QP's link is known to be sent, and
    only when the next stage is the QP's (a client-to-NP link sends its one text,
    as before). If the QP phone *is* the notify number it gets the one link text
    only. With no `qpPhone`, the notify number gets the one "ready for Section II"
    text instead.
  - When the QP signs and the page is completed, the notify number gets the
    completed notice once. (With an NP stage, the NP phone gets its link after the
    QP signs, and the notify number is told when the NP completes the page.)
  - The notify number is the link's own `notifyPhone` if it has one. A staged
    session has none, so it is the Worker's `NOTIFY_PHONE` variable (Tom's
    number). `NOTIFY_PHONE` is read when a notice is sent and is never stored in a
    session.
  - A `driveChain` notice still goes to its `noticePhone` through the TEST relay
    (the relay does not depend on `SMS_ENABLED`).

  Those are results of a signer's own action and go to staff numbers. Every one of
  them counts against the link's 5 texts and the daily limit, and a retry of the
  same Submit never sends one twice.
- **Those notices can never reach the client.** Staging refuses a `qpPhone`,
  `npPhone` or `driveChain.noticePhone` that is the client's phone (`400`). As a
  second guard, a session that began staged drops any notice number equal to the
  stored client phone when it is released and again at the client's Submit, and the
  notice paths skip such a number. `NOTIFY_PHONE` is held to a stricter rule: a
  session that began staged uses it only when that exact number was checked
  against the client's phone. The check is made at the client's Submit, the last
  moment the client phone is known, and the session keeps only a mark of the
  default that was checked (`defaultNoticeCheck`, a SHA-256 of that default
  number; never the client's phone). At notice time the default is used only if
  the mark matches the `NOTIFY_PHONE` in force then. So:
  - if `NOTIFY_PHONE` is the staged session's client phone, that session never
    texts it, at the client's Submit or at completion;
  - if `NOTIFY_PHONE` is changed after the client's Submit, sessions already past
    Section I get no default notice (the new number was never checked);
  - a staged session whose client signed before this check existed has no mark and
    gets no default notice. A `notifyPhone` stored on the session still works;
  - a staged session with no client phone on file is marked safe: the service has
    no number for that client, so the default cannot be the client through staging.

  Ordinary invitations are not affected.
- The status is `staged` from the moment the session is created; it is never
  `awaiting_client` first. The release is one step inside the session's Durable
  Object, so two sends at once release it once.
- No provider is treated specially by the Worker. Any provider-specific rule
  belongs to the helper that calls these endpoints.

## Auth

Same as every other `/api/staff/*` route: the `STAFF_API_KEY` secret, sent as
`Authorization: Bearer <key>` or `X-Staff-Key: <key>`.

| Situation | Answer |
| --- | --- |
| `STAFF_API_KEY` not set on the Worker | `501`, code `staff_not_configured` |
| Key missing or wrong | `401`, code `unauthorized` |

Tools without an `Origin` header may call these routes. A browser must be on the
signing page's origin (use `POST` for discard from a browser; CORS preflight allows
`GET` and `POST`).

## 1. Stage a session

`POST /api/staff/staged-sessions`

```json
{
  "name": "Alex Sample",
  "dob": "1990-01-15",
  "medicaidId": "999999999A",
  "recordNumber": "TEST-0001",
  "provider": "Sample Provider",
  "clientPhone": "5555550100",
  "clientEmail": "alex.sample@example.com",
  "operationId": "op-staged-0000000001"
}
```

| Field | Rules |
| --- | --- |
| `name` | Required text (`400` when missing, blank or not a string; a number is refused). |
| `dob` | Optional. `YYYY-MM-DD` or `MM/DD/YYYY`, must be a real date; stored as `YYYY-MM-DD`. |
| `medicaidId`, `recordNumber` | Optional; may be blank (the record number can be unknown). Text, or a number. |
| `provider` | Optional text. Stored as the prefill's `agencyName`. `agencyName` is accepted as an alias (`provider` wins). |
| `pcpDate` | Optional, same date rules as `dob`. |
| `clientPhone` | Optional. Must be a valid phone (`400` otherwise). A US number (10 digits, or 11 starting with 1, with or without `+`) is stored as `+1XXXXXXXXXX`. Another country's number is accepted only with a leading `+` and 10 to 15 digits, and is stored as `+` and its digits. |
| `clientEmail` | Optional. Must look like an email (`400` otherwise). Stored only; never used to send. |
| `includeQp` | Boolean. **Defaults to `true` when left out** (a staged session expects a QP signature; note that `POST /api/invites` defaults to `false`). An explicit `null` or non-boolean is `400`. |
| `includeNp` | Boolean. Defaults to `false` when left out. An explicit `null` or non-boolean is `400`. |
| `qpPhone`, `npPhone`, `qpAgency`, `driveChain` | Optional, same rules as `POST /api/invites`, with one more: `qpPhone`, `npPhone` and `driveChain.noticePhone` must not be the same number as `clientPhone`, however it is written (`400`, code `notice_phone_is_client`, "notification phone must not be the client's phone"). |
| `label` | Ignored. Labels are copied into the staff list, which must hold no names or numbers, so a staged session never has one. |
| `source` | Short text, default `"sf-eligibility"`. |
| `operationId` | Optional, 16 to 64 letters, digits, `-` or `_`. A retry with the same ID and body returns the same session; the same ID with a different body is `409` (`operation_conflict`). See "Retries" below. |

The header fields (`name`, `dob`, `medicaidId`, `recordNumber`, `provider` or
`agencyName`, `pcpDate`) may also be nested under `"prefill": { ... }`. A top-level
value wins when both are given.

### Retries

An `operationId` names one staging for as long as that session lives (until its
`expiresAt`, 7 days by default):

| The earlier session is… | A retry with the same `operationId` and body answers |
| --- | --- |
| still staged | `201`, the same `id`, `sent: false`, `queued: true` |
| released by staff | `201`, the same `id`, its current `status`, `sent: true`, `queued: false`. It is not staged again. |
| discarded while staged | `409`, code `discarded`, with `id`, `status: "revoked"`, `sent: false`, `queued: false` |
| released, then revoked | `409`, code `revoked`, with `sent: true`, `queued: false` |

After a `409` `discarded` (or `revoked`), stage again with a **new** `operationId`.

The ID is not remembered forever. Once the session has expired, its claim is gone
too, and the same `operationId` then creates a **fresh** staged session with a new
`id`. So do not reuse an old `operationId` to "look up" a session after a week: use
one ID per staging attempt, and retry only while that attempt is recent.
`sent` is true exactly when staff have released the session (`releasedAt` is set).
`queued` is true exactly when it is waiting in the Ready-to-Send queue now.

Stored prefill (the shape invitations use, so the client page fills it):
`{ name, dob, medicaidId, recordNumber, agencyName, pcpDate? }`, plus
`headerLocked: true`, `staged: true`, `source`, `stagedAt`, and the optional
client phone and email.

Response `201`:

```json
{
  "ok": true,
  "id": "kT3…32-character-token…",
  "status": "staged",
  "badge": "Staged — Not Sent Yet",
  "headerLocked": true,
  "sent": false,
  "queued": true,
  "createdAt": "2026-12-21T15:00:00.000Z",
  "expiresAt": "2026-12-28T15:00:00.000Z",
  "hasClientPhone": true,
  "hasClientEmail": true
}
```

`id` is the session token; keep it to send or discard the session later. The
response deliberately has **no signing URL**. For a session that is still staged,
`queued` is `false` only if the staff list could not be updated after three tries (the session exists
but may not show in the queue; retry with the same `operationId`, which lists the same session and never makes a second one). A staged session expires like any link
(`SESSION_TTL_SECONDS`, 7 days by default), counted from staging.

## 2. List the queue

`GET /api/staff/staged-sessions`

Sessions still `staged` and not expired, newest first.

```json
{
  "ok": true,
  "count": 1,
  "smsEnabled": false,
  "smsConfigured": false,
  "sessions": [
    {
      "id": "kT3…",
      "status": "staged",
      "badge": "Staged — Not Sent Yet",
      "name": "Alex Sample",
      "dob": "1990-01-15",
      "medicaidId": "999999999A",
      "recordNumber": "TEST-0001",
      "provider": "Sample Provider",
      "clientPhone": "+15555550100",
      "clientEmail": "alex.sample@example.com",
      "headerLocked": true,
      "source": "sf-eligibility",
      "stagedAt": "2026-12-21T15:00:00.000Z",
      "releasedAt": null,
      "createdAt": "2026-12-21T15:00:00.000Z",
      "expiresAt": "2026-12-28T15:00:00.000Z",
      "includeQp": true,
      "includeNp": false
    }
  ]
}
```

`?all=1` also includes sessions that were staged and later released or discarded,
with their current `status` and `badge`. Header fields are blank once a session is
discarded or the client has signed, because the prefill is deleted then.

The `staff:index` Durable Object still holds no prefill, names or phone numbers: it
only records that a link was staged (`staged`, `stagedAt`, `releasedAt`). The header
details in this list are read from each session's own Durable Object.

## 3. Send (release) a staged session

`POST /api/staff/staged-sessions/:id/send` — body optional: `{ "sendSms": false }`

Changes `staged` to `awaiting_client`, sets `releasedAt`, and keeps the prefill and
`headerLocked`. No automatic reminder is scheduled (`nextReminderAt` stays `null`).

```json
{
  "ok": true,
  "id": "kT3…",
  "status": "awaiting_client",
  "released": true,
  "releasedAt": "2026-12-21T18:00:00.000Z",
  "clientUrl": "https://garnertom6-del.github.io/pcp-signature-form/#client=kT3…",
  "headerLocked": true,
  "sms": { "requested": false, "sent": false, "reason": "not_requested" }
}
```

| Situation | Answer |
| --- | --- |
| Staged | `200`, released |
| Already released (not revoked) | `200` with `"alreadyReleased": true` and the same `clientUrl`; `status` is the current one |
| Discarded / revoked | `410` |
| Unknown or expired id | `404` |
| A link that was never staged | `409`, code `not_staged` |
| Staged, with under a minute left before it expires | `410`, `status: "expiring"`; not released (a signed page could no longer be saved to it). Stage it again. |
| `sendSms` not a boolean | `400` |

Texting: the client link is texted to the stored client phone only when
`sendSms` is `true`, `SMS_ENABLED` is `"true"` and a provider is configured. It uses
the normal delivery path, so the per-link and daily allowances apply. The session is
released either way; `sms` says what happened.

**The release text is sent once, durably.** Every `sendSms: true` asks for the same
one text, recorded with the link. Two sends at once, a double click, or a retry
hours or days later all share it: one text goes out and the others report
`already_sent` (or `already_requested` while the first is still going out). If the
release itself was made without a text, the first later `sendSms: true` sends it.

**There is no resend here.** Through this endpoint a released session texts the
client at most once; a `resend` or `operationId` field in the body is ignored. If
the client needs the link again, copy `clientUrl`, or use the existing manual
routes (`POST /api/staff/sessions/:token/remind`, or the signing page's
`POST /api/sessions/:token/sms`), which have their own limits.

A text is never sent for a link with under a minute left (`expiring`), including a
text asked for some time after the release.

| `sms.reason` | Meaning |
| --- | --- |
| `not_requested` | `sendSms` was not `true`. Nothing is ever texted in this case. |
| `sms_disabled` | `SMS_ENABLED` is not `"true"`. |
| `sms_not_configured` | Texting is on but no provider credentials are set. |
| `no_client_phone` | No client phone was stored. |
| `quiet_hours` | 9 PM to 8 AM Eastern: no text. Send again later with `sendSms: true`. |
| `already_sent` | The link's text was already sent. This endpoint never sends a second one. |
| `expiring` | The link expires in under a minute, so it was not texted. |
| `already_requested` | Another `send` call is sending that text right now. |
| `uncertain` | The provider gave no clear answer (timeout or 5xx), so the text may or may not have gone. It is never retried from this endpoint, and later sends keep reporting `uncertain`; if the client did not get it, give them `clientUrl` or use a manual route. |
| `not_sent` | The provider refused the text. The next `sendSms: true` tries again. |
| `already_signed` | The client has already signed. |
| `limit`, `failed` | The per-link or daily allowance was used up, or the text could not be attempted. |

On success: `"sms": { "requested": true, "sent": true, "provider": "quo" }`.
Without `sendSms: true` a send never texts.

After release the link is an ordinary invitation: `GET /api/sessions/:token` returns
`status: "awaiting_client"`, the `prefill`, and `headerLocked: true` so the client
page can lock the header. Sessions without the flag answer exactly as before.

## 4. Discard a staged session

`POST` or `DELETE /api/staff/staged-sessions/:id/discard`

Revokes a session that is still staged (for example a test session). Its prefill,
phones, email and `driveChain` details are deleted. If a discard and a send arrive
together, exactly one wins: the session is either discarded (the send gets `410`)
or released (the discard gets `409`).

```json
{ "ok": true, "status": "revoked", "revokedAt": "2026-12-21T15:05:00.000Z" }
```

Only allowed while the status is `staged`: a released session answers `409`
(code `not_staged`), so this route cannot end a live link by accident. Use
`POST /api/staff/sessions/:token/revoke` for a live link. Discarding twice is `200`.
Unknown or expired ids are `404`.

## The staff dashboard

`GET /api/staff/sessions` shows a staged row with badge `Staged — Not Sent Yet` and
`clientUrl`, `qpUrl`, `npUrl` and `activeUrl` all `null` until it is released.

## Example

```sh
KEY="…staff key…"
API="https://pcp-signature-sessions.example.workers.dev"

# Stage (sends nothing)
curl -s -X POST "$API/api/staff/staged-sessions" -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" \
  -d '{"name":"Alex Sample","dob":"1990-01-15","medicaidId":"999999999A","recordNumber":"TEST-0001","provider":"Sample Provider","clientPhone":"5555550100"}'

# Queue
curl -s "$API/api/staff/staged-sessions" -H "Authorization: Bearer $KEY"

# Release without texting, then copy clientUrl from the answer
curl -s -X POST "$API/api/staff/staged-sessions/<id>/send" -H "Authorization: Bearer $KEY"

# Or discard a test session
curl -s -X DELETE "$API/api/staff/staged-sessions/<id>/discard" -H "Authorization: Bearer $KEY"
```

Tests: `cd worker && npm test` (`test/staged.test.js`).
