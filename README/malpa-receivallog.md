# malpa-receivallog.user.js — Malpa Receival Log

Desktop Canary7, **Receipt Enquiry** (sidebar > RECEIVING > Receipt Enquiry). Adds a **Billed**
column to the start of every result row:

- empty box: no log yet; click to open the receival log form
- tick: logged; click to open it again
- solid: logged and sent to the client (Submit ZDT raised or commented on a Zendesk ticket)
- amber `?`: the server could not be asked; the tooltip says why

The form records container and unpack type, the quantities the client's rate card bills for,
who received it and for how long, extra work, discrepancies and notes. **Save** stores it;
**Submit ZDT** saves, then sends the receipt log to the client in Zendesk.

## Where it saves (1.10.0)

Everything goes to **canary7-proxy on the VM** (`http://192.168.1.27:8790`), in `proxy/receivallog_route.py`:

| Call | What |
|---|---|
| `POST /receivallog {mode: "list"}` | which receipts are logged / billed |
| `POST /receivallog {mode: "get", receipt_num, company_code}` | one saved log |
| `POST /receivallog {mode: "save", record}` | save the form |
| `POST /receivallog {mode: "ticket", ...}` | Submit ZDT: the server opens the Zendesk ticket (or comments on the one already open) as Inventory Management |
| `GET /receivallog/ratecard` | the rate card, to show only the rows a client is billed for |

The logs live in Supabase `receivals.receival_log`. The office reviews, approves and bills them on
**wms.internalsoft.com > Billing > Receivals**; every change, from the floor or the office, is kept
in that page's history. Changing a log the office has already approved sends it back to them for
review; changing one already billed marks it disputed so it is looked at again.

The server knows who you are from your own Canary7 session; there is no key in this script. It is
on the warehouse network only.

## Submit ZDT soft allocates the receipt (1.11.0)

Once the Zendesk ticket has gone, the form asks the internal site
(`POST /api/receivals/allocate` on wms-internalsoft-com) to soft allocate every order of that
client with any item received on the receipt, oldest orders first. It runs in the background on
the site; **Tools > Soft Allocation** there shows it. The message under the form says it was
queued, or why not — a refusal never affects the ticket or the log.

- It goes with your own Canary7 session. The site checks it with Canary7, applies the staff rule
  and needs the permission **Soft allocate a receipt's items from the receival log** in that
  warehouse (Users > Roles). Without it the message says so; run it from Tools instead.
- Pressing Submit ZDT again while that receipt's run is still queued doesn't queue another.
- To try it against the staging site, set `localStorage['malpa.receivallog.site'] = 'staging'` in
  the Canary7 tab. Nothing else can change where it goes.

## Install the server side

```
cp proxy/receivallog_route.py /opt/canary7-proxy/
# canary7_proxy.py, next to the other blueprints:
from receivallog_route import receivallog_bp
app.register_blueprint(receivallog_bp)
systemctl restart canary7-proxy
curl -s localhost:8790/receivallog/health
```

| Setting | |
|---|---|
| `RECEIVALLOG_DSN_FILE=/opt/canary7-proxy/replen-history-dsn` | reuses the VM's replen-history login (`replen_writer`), which is a member of `receivals_floor`: it can write only the form's columns |
| `ZENDESK_EMAIL` / `ZENDESK_API_TOKEN` | already on the VM for the Suspense route; Submit ZDT uses the same agent. No Retool setting |

Anything missing makes only what needs it answer `503 {"not_configured": "<NAME>"}`, which the
form shows.

## Tests

```
node malpa-receivallog.test.js
cd proxy && python -m pytest -q test_receivallog_route.py
```
