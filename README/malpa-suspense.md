# malpa-suspense.user.js — Malpa Suspense

A Tampermonkey userscript for the Zebra TC51 handhelds. It adds a **Suspense** item to the Canary7
sidebar, with a badge showing how many inventory records are in suspense. Tapping it opens a
**Suspense** tab at the end of Canary7's tab bar, like Malpa Replen.

Version 0.1.0. **Not yet live:** the GUI and architecture are built and tested offline; the backend
pieces in [Backend to plug in](#backend-to-plug-in) have to be set up on the VM first.

It uses Malpa Replen's shell, tokens, dimensions and font sizes (light and dark), with its own
prefix (`msp-`), so both can be open at once.

---

## What the operator sees

**The table**, longest-suspended first:

| Column | Source |
|---|---|
| Location | Suspense card `location_code` |
| Item | Suspense card `item_code` |
| Qty | `suspended_quantity`, shown in the record's own unit (a carton record of 12 EA shows 2) |
| By | Who short-picked it: card `suspended_by`, else the inventory log |
| Time | Since suspension: `59m` → `1h 1m` → `2d 3h`. Amber after 4 h, red after a day |
| Ord | Orders unable to allocate for that item (card `orders_unable_to_allocate`) |
| ⋮ | The action sheet (tapping anywhere on the row opens it too) |

**The action sheet:**

| Action | What it does |
|---|---|
| See allocated orders | The affected-orders card, split into *Allocated to this stock* and *Unable to allocate*. Each order has ⋮ with the Shipping Enquiry actions (send to pool, hold with a comment, release hold). |
| Send orders back to pool | The same screen with every allocated order pre-ticked; **Send N to pool** asks to confirm, then sends them one at a time. |
| Book out inventory | Asks for a quantity only (defaults to the suspended amount). Optional **Also send a ticket to the client** with the order picker. |
| Send ticket to client | Order picker (all ticked), **Send ticket to client**. Optional **Also book out the stock** with the quantity. |
| Clear suspense | Confirm, then clear. |
| Last movements | 30 days of transfers, adjustments, check-ins and replens for the item, with a filter. Rows at this location are highlighted. |
| Request user training | Shows who short-picked it, an optional comment, then **Send training request** to Slack. |

The badge updates every minute (sidebar and tab), and the list refreshes every minute while on screen.

---

## Decisions

Decided with Zaynne (30 Nov 2026), or by the build where noted. **VERIFY** marks something to
confirm on the first live run.

1. **TC51 first.** Same dimensions and font sizes as Malpa Replen (44 px controls, 11–15 px text,
   520 px max width on bigger screens). The table is a 7-column grid sized for the TC51's ~360 px
   CSS width. Location and item codes **wrap instead of truncating**, because a cut-off location
   is a wrong location.
2. **Badge on the sidebar item and on the tab.** It counts suspended inventory records, comes from
   `GET /suspense/count` (proxy cache 20 s), polls every 60 s while the page is visible, and is
   hidden at 0 or when the proxy cannot answer.
3. **The list comes from a Metabase card through canary7-proxy, not Canary7's API.** Canary7 has
   no confirmed filter for `suspended_quantity > 0`, and paging through all inventory on a handheld
   is not workable. The Metabase key stays on the VM, because this repo is public.
4. **Suspended by = the user who short-picked it, from the inventory log** (Zaynne). The card can
   supply `suspended_by` directly. If it does not, the script reads
   `logging/inventory_log/list` for the item, one item at a time, and takes the newest row at that
   location whose `transaction_type` matches `/short|suspen/i`. If there is none, it takes the
   latest pick from that location. **VERIFY** the real `transaction_type` text of a short pick and
   tighten `SUSPENSE_TX`.
5. **Time suspended** = the log row's time when found, else the card's `suspended_at` (the record's
   `updated_at`).
6. **Orders card: you build it** (Zaynne). There is a draft in `proxy/sql/suspense-cards.sql`. "Allocated" means In Wave
   or Pick Pending for that item; "unable to allocate" means In Pool with that item short. The draft
   works at item level. If `job_instruction` carries the from-location, the commented clause
   narrows "allocated" to orders picking from this exact location.
7. **Book out asks only for a quantity** (Zaynne). Everything else is filled in:
   `POST inventory/inventory/multi-adjust [{id, adjustment_type_id:"8", quantity:-n, reason_code:""}]`.
   This is the body the clear-vagrants skill proved live. `n` is in the record's unit and is capped
   at on-hand. The default is the suspended amount.
8. **Book out clears suspense first** (by the build). Suspended units cannot be adjusted
   (api-traps 5). If the adjust then fails, the screen says, in red, that the stock now shows
   **available** and must be booked out in Canary7. **VERIFY** whether Canary7 would book out
   suspended stock directly. If it can, set `BOOKOUT_CLEARS_SUSPENSE_FIRST = false`.
9. **Book-out reason code is blank** (as proven). **VERIFY** whether you want a reason (for example
   "Stock Not Present"); set `BOOKOUT_REASON_CODE`.
10. **Clear suspense parameter is a guess: `id=<inventory id>`.** No capture records what
    `inventory/inventory/clear-suspense` reads. Success is decided by reading the record back
    (suspended must be 0), never by the 200, so a wrong parameter shows "Nothing was cleared"
    instead of a false success. **VERIFY** it on the first live clear and fix `CLEAR_SUSPENSE_PARAMS`
    (it may be `location_id`, which would clear the whole location, as you described).
11. **Book out and ticket cross-link** (Zaynne). Each screen has a checkbox for the other. The
    book-out always runs first. A book-out that succeeds is final even if the ticket then fails;
    the screen moves to the ticket screen so only the ticket is retried, never a second book-out.
12. **One Zendesk ticket per order** (by the build). The macro wording is per order and clients track
    per order. A re-send for the same record and order within 24 h returns the existing ticket
    instead of emailing the client twice (Zendesk does not de-duplicate). The ticket is built from
    the macro (`GET /api/v2/macros/{id}/apply.json`: subject, comment, status, tags), plus the
    requester and the tag `malpa_suspense`. Placeholders the proxy fills in the macro text:
    `{order_number}` `{item_code}` `{description}` `{location_code}` `{company_code}` `{booked_out}`.
13. **The Zendesk requester comes from a mapping file**, `company_id → requester_id` or
    `organization_id + requester_email`. Without an entry, the screen names the company and nothing
    is sent.
14. **Training goes through the Canary7 Alerts bot** (Zaynne added it to #further-training-required),
    with `chat.postMessage` to the channel ID, not a webhook. The message names the short-picker as
    having made a false short pick. It also gives the location, item, client, quantity and time,
    the reporting user, and the comment.
15. **Shipping Enquiry actions on the handheld**: send to pool, hold (with a comment) and release.
    **Cancel and delete are left out on purpose**: they are destructive and belong on a desk.
16. **Every write is behind an explicit tap and is verified by reading back.** Send to pool must
    end In Pool. Hold must show `on_hold`. Book out must reduce on-hand by exactly the booked base
    units. Clear must leave suspended at 0. Orders past Pick Pending are refused before any call.
17. **The proxy checks who is asking before posting to Zendesk or Slack.** It requires the
    operator's live Canary7 bearer, checked against `configuration/user` and cached for 10 minutes.
    The reporter in the Slack message is that checked user, not what the handheld claims. Rate
    limits: 40 ticket calls and 10 training requests per user per hour.
18. **Audit trail.** Every action is POSTed to `/suspense/audit` as fire-and-forget, appended to
    `suspense-audit.ndjson` on the VM.

---

## Backend to plug in

In this order. Each missing piece only disables its own action: the screen names what is missing
(for example *"…is not set up on the Malpa proxy yet (SUSPENSE_ORDERS_CARD_ID)"*).

1. **Install the proxy route.**
   ```bash
   cp proxy/suspense_route.py /opt/canary7-proxy/
   ```
   Add the following to `canary7_proxy.py` beside the other blueprints:
   ```python
   from suspense_route import suspense_bp
   app.register_blueprint(suspense_bp)
   ```
   Then `systemctl restart canary7-proxy` and check `curl http://192.168.1.27:8790/suspense/health`.
2. **Metabase cards.** Check the VERIFY columns in `proxy/sql/suspense-cards.sql` with
   `metabase_describe_table`. Save both cards in collection 83 ("Tamper Monkey") with Number
   template tags, then add to `/etc/canary7-proxy/proxy.env`:
   `SUSPENSE_LIST_CARD_ID`, `SUSPENSE_LIST_CARD_TAGS=warehouse_id`,
   `SUSPENSE_ORDERS_CARD_ID`, `SUSPENSE_ORDERS_CARD_TAGS=item_id,location_id,company_id`.
3. **Slack.** Set `SUSPENSE_SLACK_BOT_TOKEN` (the Canary7 Alerts bot's `xoxb-` token; it falls back to
   `SLACK_BOT_TOKEN`) and `SUSPENSE_SLACK_CHANNEL` (the channel ID of #further-training-required,
   from the channel's About panel). `not_in_channel` means the bot is not a member;
   `channel_not_found` means the ID is wrong.
4. **Zendesk.** Set `ZENDESK_SUBDOMAIN=malpa3plsupport`, `ZENDESK_EMAIL`, `ZENDESK_API_TOKEN`, and
   `SUSPENSE_ZENDESK_MACRO_ID` (the "insufficient stock moved to back order" macro, as used on
   ticket 49737). Write `/etc/canary7-proxy/suspense-requesters.json`, mode 600:
   `{"46": {"organization_id": 123, "requester_email": "ops@client.example"}}`.
   Optionally add the placeholders from decision 12 to the macro text.
5. **First live run on MA-TRL (company 46).** Short-pick a test item to create suspense, then
   confirm in turn:
   - the short-pick `transaction_type` (decision 4)
   - the clear-suspense parameter (decision 10)
   - whether book out needs the clear first (decision 8)
   - the reason code (decision 9)

   Then fix the constants at the top of section 0 and bump `@version`.
6. **Release** with the `release-userscript` skill. Tampermonkey only updates the fleet on a
   version bump.

---

## How it works

| Step | Call |
|---|---|
| List / badge | proxy `GET /suspense/list` · `GET /suspense/count` → Metabase card |
| Affected orders | proxy `GET /suspense/orders?item_id=&location_id=&company_id=` → Metabase card |
| Suspended by · movements | `GET https://malpa.canary7.com/logging/inventory_log/list?item_code=&company_id=&start_date=&end_date=&sort=-transaction_time` (auths on `x-access-token`) |
| Re-read a record | `GET inventory/inventory&location_code=` (prefix match, filtered on id) |
| Clear suspense | `GET inventory/inventory/clear-suspense&id=` (mutating GET; parameter to verify) |
| Book out | `POST inventory/inventory/multi-adjust` |
| Find an order | `GET outbound …/shipment/shipment-header?company_id=&shipment_number=` |
| Send to pool | `GET outbound …/shipment/shipment-header/send-to-pool?id=` (200 `null` either way; read back) |
| Hold / release | `POST outbound …/shipment/shipment-header/hold` or `/un-hold`, body = the header record (+ `hold_comment`) |
| Ticket | proxy `POST /suspense/ticket` → Zendesk |
| Training | proxy `POST /suspense/training` → Slack `chat.postMessage` |
| Audit | proxy `POST /suspense/audit` → `suspense-audit.ndjson` |

Canary7 calls use the operator's own token, so Canary7's role permissions apply as usual. The floor
role needs `clear-suspense`, `multi-adjust` and `send-to-pool`. The proxy's floor denylist does not
apply here, because these calls go to Canary7 directly, as the handheld scripts' calls always have.

## Tests

```bash
node malpa-suspense.test.js
```

```bash
cd proxy && python -m pytest -q test_suspense_route.py
```

The first gives 76 checks on the real script source, in a stubbed DOM. The second gives 14
checks on the proxy route with Metabase, Zendesk, Slack and Canary7 stubbed.

Debug handle on the device: `window.__malpaSuspense` (state, pure functions, and `CONFIG` with the
VERIFY constants).
