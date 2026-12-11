# c7-receipt-date-setter.user.js — C7 Receipt Date Setter

Canary7 **Receiving** screen (handhelds and desktop). Adds a **Set Date** button to the
Receiving card header. One tap:

1. reads the receipt number on screen and loads that receipt (exact match only);
2. stops if **Source City** already names a ticket;
3. has the Malpa server open a Zendesk ticket to the client for that receipt;
4. writes the receipt header: **Source State** = today (`dd/mm/yyyy`), **Source City** = `Ticket #<id>`.

Receival Log's **Submit ZDT** later comments on the ticket in Source City, so the client sees one
thread per delivery.

## Where the ticket comes from (1.6.0)

Until 1.5.2 the script called two Retool workflows ("zd Requester", "zd Ticket create"). Retool
was turned off in December 2026 and every tap failed with Retool's
`403 You have reached your workflow usage limit`.

Now it is one call to **canary7-proxy on the VM** (`http://192.168.1.27:8790`),
`proxy/receiptdate_route.py`:

| Call | What |
|---|---|
| `POST /receiptdate/ticket {receipt_num, date}` | checks your Canary7 session, reads the receipt from Canary7, finds the client's Zendesk contact (`zd_company_requester`, Metabase card 1163 — the table Retool read), opens the ticket as Inventory Management. Replies `{ok, ticket_id, existing}` |
| `GET /receiptdate/health` | config only |

- `409` — the receipt already has a ticket in Source City; nothing is sent.
- A second tap after a failed receipt update gets the **same** ticket back (`existing: true`),
  never a second one (ledger: `/opt/canary7-proxy/receiptdate-tickets.ndjson`).
- `422` — the client has no Zendesk contact; add them to `zd_company_requester`.
- No key is in the script. The server is on the warehouse network only.

## The ticket

Word for word what the Retool workflow sent (checked against tickets 50811, 50929 and 50930):

> **Receipt VAN4520-9 Has Arrived at the Warehouse**
>
> Hey team,
>
> Receipt VAN4520-9 has arrived to Malpa today.
>
> The team will begin processing this receipt when they are able. You will be notified upon
> completion of this receipt.
>
> Kind regards.

Requester = the client's contact, organisation = theirs, public comment by and assigned to
Inventory Management (Zendesk adds that agent's newsletter signature), status pending, priority
normal, Detailed Request Type = ASN query. The receipt number is in capitals.

To change it later, set these in `proxy.env` on the VM and restart; no code change needed:

| `proxy.env` | Default |
|---|---|
| `RECEIPTDATE_ZENDESK_SUBJECT` | `Receipt {receipt_num} Has Arrived at the Warehouse` |
| `RECEIPTDATE_ZENDESK_BODY` | the HTML above |
| `RECEIPTDATE_ZENDESK_TYPE_FIELD_ID` / `_TYPE_VALUE` | Detailed Request Type = `drt_asn_query` (set `_TYPE_VALUE=` to leave it off) |
| `RECEIPTDATE_ZENDESK_STATUS` / `_PRIORITY` | `pending` / `normal` |
| `RECEIPTDATE_ZENDESK_ASN_FIELD_ID` / `_TAGS` | off (the Retool tickets set neither; `20404017733913` is Order / ASN Number) |

`{receipt_num}`, `{company_code}` and `{date}` are filled in. Zendesk and the requester map reuse
what Suspense and Receival Log already set (`ZENDESK_EMAIL`, `ZENDESK_API_TOKEN`, `METABASE_*`).

## Install the server side

```
cp proxy/receiptdate_route.py /opt/canary7-proxy/
# canary7_proxy.py, next to the other blueprints:
from receiptdate_route import receiptdate_bp
app.register_blueprint(receiptdate_bp)
systemctl restart canary7-proxy
curl -s localhost:8790/receiptdate/health
```

## Install the script

1.5.2 was installed from a file and has no update URL, so each device must install 1.6.0 once from
`https://raw.githubusercontent.com/Malpa-3PL/Warehouse-Scripts/main/c7-receipt-date-setter.user.js`.
Tampermonkey replaces 1.5.2 (same name and namespace) and keeps it updated from then on.
