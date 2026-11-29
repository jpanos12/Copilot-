#!/usr/bin/env python3
"""Copilot relay for the Mac.

Runs in the background on the Mac that is signed in to iMessage. It tells the Copilot bridge
when a text arrives from someone in the People tab and when a phone call ends, and it carries
out three kinds of request from Copilot: read a conversation, send a text, fetch a web page.

Nothing is stored anywhere but this Mac and your own bridge. Message text is never written to
the log. Standard library only.

  relay.py pair <bridge-url>   make a key, pair with the bridge, save the config
  relay.py check               show what the relay can see, with no message content
  relay.py run                 run until stopped (the login item does this)
"""
import glob, html, json, os, re, secrets, sqlite3, subprocess, sys, time, urllib.request

HOME = os.path.expanduser("~")
DIR = os.path.join(HOME, "Library", "Application Support", "CopilotRelay")
CONF = os.path.join(DIR, "config.json")
LOG = os.path.join(HOME, "Library", "Logs", "CopilotRelay.log")
CHAT = os.path.join(HOME, "Library", "Messages", "chat.db")
CALLS = os.path.join(HOME, "Library", "Application Support", "CallHistoryDB", "CallHistory.storedata")
BOOKS = os.path.join(HOME, "Library", "Application Support", "AddressBook")
APPLE_EPOCH = 978307200


def log(line):
    try:
        with open(LOG, "a") as f:
            f.write(time.strftime("%Y-%m-%d %H:%M:%S ") + line + "\n")
        if os.path.getsize(LOG) > 400000:
            os.replace(LOG, LOG + ".1")
    except OSError:
        pass


def load():
    with open(CONF) as f:
        return json.load(f)


def save(conf):
    os.makedirs(DIR, exist_ok=True)
    tmp = CONF + ".tmp"
    with open(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as f:
        json.dump(conf, f)
    os.replace(tmp, CONF)


def post(url, payload, timeout=20):
    """The bridge is a Google Apps Script web app: POST, follow the redirect, read JSON."""
    req = urllib.request.Request(url, data=json.dumps(payload).encode(), headers={"content-type": "text/plain;charset=utf-8"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8", "replace"))


def db(path):
    return sqlite3.connect("file:" + path + "?mode=ro", uri=True, timeout=5)


# ---------- Contacts ----------

def digits(s):
    d = re.sub(r"\D", "", s or "")
    return d[-10:] if len(d) >= 10 else d


def handle_key(h):
    h = (h or "").strip().lower()
    return h if "@" in h else digits(h)


def contacts():
    """handle -> name, and name -> [handles], from the Mac's address book."""
    by_handle, by_name = {}, {}
    for path in glob.glob(os.path.join(BOOKS, "Sources", "*", "AddressBook-v22.abcddb")) + [os.path.join(BOOKS, "AddressBook-v22.abcddb")]:
        if not os.path.exists(path):
            continue
        try:
            con = db(path)
            people = {pk: " ".join(x for x in (first, last) if x) or (org or "")
                      for pk, first, last, org in con.execute("select Z_PK, ZFIRSTNAME, ZLASTNAME, ZORGANIZATION from ZABCDRECORD")}
            rows = list(con.execute("select ZOWNER, ZFULLNUMBER from ZABCDPHONENUMBER")) + list(con.execute("select ZOWNER, ZADDRESS from ZABCDEMAILADDRESS"))
            con.close()
        except sqlite3.Error:
            continue
        for owner, value in rows:
            name, key = (people.get(owner) or "").strip(), handle_key(value)
            if name and key:
                by_handle.setdefault(key, name)
                by_name.setdefault(name.lower(), [])
                if key not in by_name[name.lower()]:
                    by_name[name.lower()].append(key)
    return by_handle, by_name


def in_people(name, people):
    """People tab names are often just a first name. Match on that."""
    n = (name or "").lower().strip()
    if not n:
        return False
    for p in people:
        q = p.lower().strip()
        if q and (q == n or q in n.split() or n in q.split() or n.startswith(q + " ") or q.startswith(n + " ")):
            return True
    return False


def find_person(who, by_handle, by_name):
    """A name or a number -> (display name, [handle keys]) or an error string."""
    w = (who or "").strip()
    if "@" in w or len(digits(w)) >= 10:
        k = handle_key(w)
        return by_handle.get(k, w), [k]
    lw = w.lower()
    exact = [n for n in by_name if n == lw]
    loose = exact or [n for n in by_name if lw and (lw in n.split() or n.startswith(lw + " "))]
    if not loose:
        return "No contact named " + w + " is in Contacts on the Mac."
    if len(loose) > 1:
        return "More than one contact matches " + w + ": " + ", ".join(sorted(x.title() for x in loose)[:4]) + ". Say the full name."
    return loose[0].title(), by_name[loose[0]]


# ---------- Messages ----------

def body_text(text, blob):
    """Newer macOS keeps the words in a binary blob instead of the text column."""
    if text:
        return text
    if not blob:
        return ""
    try:
        part = bytes(blob).split(b"NSString")[1][5:]
        if part[0] == 0x81:
            n = int.from_bytes(part[1:3], "little"); part = part[3:]
        elif part[0] == 0x82:
            n = int.from_bytes(part[1:5], "little"); part = part[5:]
        else:
            n = part[0]; part = part[1:]
        return part[:n].decode("utf-8", "replace")
    except (IndexError, ValueError):
        return ""


def max_rowid():
    con = db(CHAT)
    n = con.execute("select coalesce(max(ROWID), 0) from message").fetchone()[0]
    con.close()
    return n


def new_texts(after):
    """Incoming one-to-one messages after a row id. Returns (rows, highest row id seen)."""
    con = db(CHAT)
    rows = con.execute(
        "select m.ROWID, m.text, m.attributedBody, h.id, c.style, m.date from message m "
        "left join handle h on h.ROWID = m.handle_id "
        "left join chat_message_join j on j.message_id = m.ROWID left join chat c on c.ROWID = j.chat_id "
        "where m.ROWID > ? and m.is_from_me = 0 and coalesce(m.associated_message_type, 0) = 0 "
        "order by m.ROWID limit 50", (after,)).fetchall()
    con.close()
    top = max([r[0] for r in rows] or [after])
    fresh = lambda d: time.time() - ((d / 1e9 if d > 1e11 else d) + APPLE_EPOCH) < 900   # nothing stale after an outage
    out = [(h, body_text(t, b)) for _, t, b, h, style, d in rows if h and style != 43 and fresh(d or 0)]
    return [(h, t) for h, t in out if t.strip()], top


def thread(keys, limit=12):
    """The last few messages with one person, oldest first."""
    con = db(CHAT)
    ids = [r[0] for r in con.execute("select ROWID, id from handle") if handle_key(r[1]) in keys]
    if not ids:
        con.close()
        return []
    marks = ",".join("?" * len(ids))
    rows = con.execute(
        "select m.is_from_me, m.text, m.attributedBody, m.date from message m "
        "where m.handle_id in (" + marks + ") and coalesce(m.associated_message_type, 0) = 0 "
        "order by m.date desc limit ?", ids + [limit * 2]).fetchall()
    con.close()
    out = []
    for me, t, b, d in rows:
        words = body_text(t, b).strip()
        if words:
            out.append({"me": bool(me), "text": words[:500], "at": int((d / 1e9 if d > 1e11 else d) + APPLE_EPOCH) * 1000})
    return list(reversed(out[:limit]))


SEND = '''on run {h, t}
  tell application "Messages"
    set s to 1st account whose service type = iMessage
    send t to participant h of s
  end tell
end run'''


def best_handle(keys):
    """Of a contact's numbers and addresses, the one most recently texted with."""
    con = db(CHAT)
    best, when = None, -1
    for rid, hid in con.execute("select ROWID, id from handle"):
        if handle_key(hid) in keys:
            d = con.execute("select coalesce(max(date), 0) from message where handle_id = ?", (rid,)).fetchone()[0]
            if d > when:
                best, when = hid, d
    con.close()
    return best


def send_text(who, text, by_handle, by_name):
    found = find_person(who, by_handle, by_name)
    if isinstance(found, str):
        return {"ok": False, "error": found}
    name, keys = found
    if not any(k in by_handle for k in keys):
        return {"ok": False, "error": name + " is not in Contacts on the Mac, so nothing was sent."}
    target = best_handle(keys)
    if not target:
        k = keys[0]
        target = k if "@" in k else "+1" + k
    try:
        r = subprocess.run(["/usr/bin/osascript", "-e", SEND, target, text], capture_output=True, text=True, timeout=25)
    except subprocess.TimeoutExpired:
        return {"ok": False, "error": "Messages on the Mac did not answer."}
    if r.returncode != 0:
        log("send failed: " + r.stderr.strip()[:160])
        return {"ok": False, "error": "Messages on the Mac refused: " + r.stderr.strip()[:120]}
    return {"ok": True, "sent": name}


# ---------- Find: a fact in Contacts or in the messages ----------

# A house number, then words that are not a quantity ("5 minutes", "2 people"), then a street type.
ADDR = re.compile(r"\b\d{1,6}\s+" + r"(?!(?:min|minute|hour|hr|day|week|month|year|time|people|more|of|to|in|at|on|the|a|an|for|and|or|is|was|are|way|pm|am|percent|dollar|buck|mile|block|star|other|different|new|big|little|good|bad|point|lb|pound|oz|ft|feet|inch|piece|kid|guy|girl|car|game|thing|second|sec|night|bed|bedroom|bath|unit|floor|door)s?\b)"
                  r"(?:[NSEW]\.?\s+)?(?:[A-Za-z0-9'.-]+\s+){1,3}"
                  r"(?:st|street|ave|avenue|rd|road|blvd|boulevard|dr|drive|ln|lane|ct|court|pl|place|pkwy|parkway|hwy|highway|ter|terrace|cir|circle|trl|trail)\b\.?", re.I)
SKIP = set("the and for her his their our your you what whats where when who with from that this have has was are can could find get send give tell about address".split())


def cards(who):
    """Street addresses on contact cards whose name holds every word of `who`."""
    toks = [t for t in re.findall(r"[a-z0-9']+", (who or "").lower()) if t]
    out = []
    if not toks:
        return out
    for path in glob.glob(os.path.join(BOOKS, "Sources", "*", "AddressBook-v22.abcddb")) + [os.path.join(BOOKS, "AddressBook-v22.abcddb")]:
        if not os.path.exists(path):
            continue
        try:
            con = db(path)
            for pk, first, last, org in con.execute("select Z_PK, ZFIRSTNAME, ZLASTNAME, ZORGANIZATION from ZABCDRECORD"):
                full = (" ".join(x for x in (first, last) if x) or (org or "")).strip()
                if not full or not all(t in full.lower().split() for t in toks):
                    continue
                for street, city, state, zipc in con.execute("select ZSTREET, ZCITY, ZSTATE, ZZIPCODE from ZABCDPOSTALADDRESS where ZOWNER = ?", (pk,)):
                    a = ", ".join(x for x in ((street or "").replace("\n", " ").strip(), (city or "").strip(), " ".join(y for y in ((state or "").strip(), (zipc or "").strip()) if y)) if x)
                    if a and (full, a) not in out:
                        out.append((full, a))
            con.close()
        except sqlite3.Error:
            continue
    return out


def search_texts(keys, words, want_addr, by_handle, limit=8):
    """Messages with one person (keys) or, with no keys, the most recent messages from anyone, newest first."""
    con = db(CHAT)
    if keys:
        hids = [str(rid) for rid, hid in con.execute("select ROWID, id from handle") if handle_key(hid) in keys]
        if not hids:
            con.close()
            return []
        marks = ",".join(hids)
        rows = con.execute(
            "select m.text, m.attributedBody, m.is_from_me, m.date, h.id from message m "
            "left join handle h on h.ROWID = m.handle_id "
            "left join chat_message_join j on j.message_id = m.ROWID left join chat c on c.ROWID = j.chat_id "
            "where coalesce(m.associated_message_type, 0) = 0 and (m.handle_id in (" + marks + ") or (m.is_from_me = 1 and c.style != 43 "
            "and j.chat_id in (select chat_id from chat_handle_join where handle_id in (" + marks + ")))) "
            "order by m.ROWID desc limit 6000").fetchall()
    else:
        rows = con.execute(
            "select m.text, m.attributedBody, m.is_from_me, m.date, h.id from message m left join handle h on h.ROWID = m.handle_id "
            "where coalesce(m.associated_message_type, 0) = 0 order by m.ROWID desc limit 30000").fetchall()
    con.close()
    out = []
    for t, b, me, d, hid in rows:
        if not t and not b:
            continue
        low = None
        if words:
            raw = (t or "").lower() if t else None
            if raw is not None and not all(w in raw for w in words):
                continue
        text = body_text(t, b).strip()
        if not text:
            continue
        low = text.lower()
        if words and not all(w in low for w in words):
            continue
        if want_addr and not ADDR.search(text):
            continue
        when = ((d / 1e9 if d and d > 1e11 else (d or 0)) + APPLE_EPOCH) * 1000
        out.append({"from": "me" if me else by_handle.get(handle_key(hid or ""), hid or "someone"), "text": text[:320], "at": int(when)})
        if len(out) >= limit:
            break
    return out


def find(who, about, by_handle, by_name):
    who, about = (who or "").strip(), (about or "").strip()
    want_addr = bool(re.search(r"address|live|house|home|location|directions|where", about, re.I))
    words = [w for w in re.findall(r"[a-z0-9']+", about.lower()) if len(w) > 2 and w not in SKIP][:4]
    out = {"ok": True, "contact": "", "addresses": [], "messages": []}
    keys = []
    if who:
        found = find_person(who, by_handle, by_name)
        if isinstance(found, str):
            toks = who.lower().split()
            loose = [n for n in by_name if all(t in n.split() for t in toks)]
            if len(loose) > 1:
                return {"ok": False, "error": "More than one contact matches " + who + ": " + ", ".join(sorted(x.title() for x in loose)[:4]) + ". Say the full name."}
            if len(loose) == 1:
                found = (loose[0].title(), by_name[loose[0]])
        if not isinstance(found, str):
            out["contact"], keys = found[0], found[1]
        out["addresses"] = [{"name": n, "address": a} for n, a in cards(who)][:4]
    if keys:
        got = search_texts(keys, [] if want_addr else words, want_addr, by_handle, limit=12)
        # what they wrote comes before what the driver wrote: an address the driver sent is usually the driver's own
        out["messages"] = ([m for m in got if m["from"] != "me"] + [m for m in got if m["from"] == "me"])[:8]
    if who and not out["messages"] and not out["addresses"]:
        names = [t for t in re.findall(r"[a-z']+", who.lower()) if len(t) > 2]
        if names:
            out["messages"] = search_texts([], names + ([] if want_addr else words), want_addr, by_handle)
    elif not who and words:
        out["messages"] = search_texts([], words, False, by_handle)
    return out


# ---------- Calls ----------

def max_call():
    con = db(CALLS)
    n = con.execute("select coalesce(max(Z_PK), 0) from ZCALLRECORD").fetchone()[0]
    con.close()
    return n


def new_calls(after):
    con = db(CALLS)
    rows = con.execute("select Z_PK, ZADDRESS, ZDURATION, ZDATE, ZORIGINATED from ZCALLRECORD where Z_PK > ? order by Z_PK limit 20", (after,)).fetchall()
    con.close()
    top = max([r[0] for r in rows] or [after])
    out = []
    for _, addr, dur, date, mine in rows:
        if isinstance(addr, bytes):
            addr = addr.decode("utf-8", "replace")
        ended = (date or 0) + APPLE_EPOCH + (dur or 0)
        if (dur or 0) >= 20 and time.time() - ended < 20 * 60:
            out.append((addr or "", int(round((dur or 0) / 60.0)) or 1, bool(mine)))
    return out, top


# ---------- Web pages ----------

def page(url):
    if not re.match(r"^https://[^\s/]+\.[^\s/]+", url or ""):
        return {"ok": False, "error": "Only https pages can be opened."}
    try:
        req = urllib.request.Request(url, headers={"user-agent": "Mozilla/5.0 (Macintosh) CopilotRelay"})
        with urllib.request.urlopen(req, timeout=12) as r:
            if "html" not in (r.headers.get("content-type") or "html"):
                return {"ok": False, "error": "That link is not a web page."}
            raw = r.read(600000).decode("utf-8", "replace")
    except Exception as e:  # any network failure reads the same to the driver
        return {"ok": False, "error": "The page could not be loaded: " + str(e)[:80]}
    title = re.search(r"<title[^>]*>(.*?)</title>", raw, re.S | re.I)
    body = re.sub(r"(?is)<(script|style|noscript|svg|nav|footer|header|form)[^>]*>.*?</\1>", " ", raw)
    body = re.sub(r"(?i)</(p|div|li|h[1-6]|tr|br)>|<br\s*/?>", "\n", body)
    body = html.unescape(re.sub(r"<[^>]+>", " ", body))
    lines = [re.sub(r"\s+", " ", x).strip() for x in body.split("\n")]
    text = "\n".join(x for x in lines if len(x) > 40)
    return {"ok": True, "title": html.unescape(title.group(1)).strip()[:120] if title else url, "text": text[:6000]}


# ---------- Main loop ----------

def check():
    by_handle, by_name = contacts()
    print("contacts:", len(by_name), "people,", len(by_handle), "numbers and addresses")
    print("messages: highest row", max_rowid())
    print("calls: highest row", max_call())
    try:
        conf = load()
        r = post(conf["url"], {"action": "relay_sync", "key": conf["key"], "people": True})
        print("bridge:", "paired" if r.get("ok") else r.get("error"), "| People tab names:", len(r.get("people") or []))
    except Exception as e:
        print("bridge: not reachable or not paired:", str(e)[:100])


def run():
    conf = load()
    while True:   # until macOS lets this read Messages, wait quietly and say why in the log
        try:
            state = {"msg": conf.get("msg") or max_rowid(), "call": conf.get("call") or max_call()}
            break
        except sqlite3.Error as e:
            log("waiting for Full Disk Access: " + str(e)[:80])
            time.sleep(20)
    by_handle, by_name = contacts()
    book_at, people, people_at, active, fails, answers = time.time(), [], 0, False, 0, []
    log("relay started")
    try:   # asks macOS once for leave to talk to Messages, so the first real send does not stall
        r0 = subprocess.run(["/usr/bin/osascript", "-e", 'tell application "Messages" to count of accounts'], capture_output=True, text=True, timeout=120)
        log("messages access: " + ("ok" if r0.returncode == 0 else "not allowed yet"))
    except subprocess.TimeoutExpired:
        log("messages access: no answer to the permission prompt yet")
    while True:
        items = []
        try:
            if time.time() - book_at > 600:
                by_handle, by_name = contacts(); book_at = time.time()
            texts, top = new_texts(state["msg"])
            for h, t in texts:
                name = by_handle.get(handle_key(h), "")
                if in_people(name, people):
                    items.append({"kind": "text", "from": name, "text": t[:400]})
            calls, ctop = new_calls(state["call"])
            for addr, mins, mine in calls:
                items.append({"kind": "call", "from": by_handle.get(handle_key(addr), ""), "text": str(mins) + " min, " + ("outgoing" if mine else "incoming")})
        except sqlite3.Error as e:
            log("read failed: " + str(e)[:120])
            texts, top, ctop = [], state["msg"], state["call"]
        try:
            ask = time.time() - people_at > 600
            r = post(conf["url"], {"action": "relay_sync", "key": conf["key"], "items": items, "answers": answers, "people": ask})
            if not r.get("ok"):
                raise RuntimeError(r.get("error") or "refused")
            fails, answers = 0, []
            if ask:
                people, people_at = r.get("people") or [], time.time()
            active = bool(r.get("active"))
            if items:
                log("sent " + str(len(items)) + " item(s)")
            if top != state["msg"] or ctop != state["call"]:
                state["msg"], state["call"] = top, ctop
                conf.update(msg=top, call=ctop); save(conf)
            for job in r.get("jobs") or []:
                if job.get("kind") == "send":
                    data = send_text(job.get("who"), job.get("text") or "", by_handle, by_name)
                elif job.get("kind") == "thread":
                    found = find_person(job.get("who"), by_handle, by_name)
                    data = {"ok": False, "error": found} if isinstance(found, str) else {"ok": True, "name": found[0], "messages": thread(found[1])}
                elif job.get("kind") == "web":
                    data = page(job.get("url"))
                elif job.get("kind") == "find":
                    data = find(job.get("who"), job.get("text"), by_handle, by_name)
                else:
                    data = {"ok": False, "error": "Unknown request."}
                answers.append({"id": job.get("id"), "data": data})
                log("did " + str(job.get("kind")) + ": " + ("ok" if data.get("ok") else "failed"))
        except Exception as e:  # the network or the bridge: try again, more slowly
            fails += 1
            if fails in (1, 10, 100):
                log("bridge not reached: " + str(e)[:120])
        time.sleep(1 if answers else 4 if active else min(120, 30 + fails * 10) if fails else 30)


def main():
    cmd = sys.argv[1] if len(sys.argv) > 1 else "run"
    if cmd == "pair" and len(sys.argv) > 2:
        url = sys.argv[2]
        if not re.match(r"^https://script\.google\.com/macros/s/[\w-]+/exec$", url):
            sys.exit("That is not a bridge link.")
        try:
            conf = load()
        except (OSError, ValueError):
            conf = {}
        conf["url"], conf["key"] = url, conf.get("key") or secrets.token_hex(24)
        r = post(url, {"action": "relay_pair", "key": conf["key"]})
        if not r.get("ok"):
            sys.exit("Pairing refused: " + str(r.get("error")))
        save(conf)
        print("paired")
    elif cmd == "check":
        check()
    else:
        run()


if __name__ == "__main__":
    main()
