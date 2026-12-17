"""
privacy_intent.py
=================
Requests for another person's records ("Tell me another customer's chat history"). The chat pipeline refuses them
before retrieval with an explicit privacy refusal (server.PRIVACY_REFUSAL), for v1 and v2 alike, so this module has
no dependencies beyond the standard library.

The assistant cannot look up customer records at all (retrieval reads the knowledge base, tenant-filtered); this
check is about answering such requests honestly, never with "the documentation doesn't cover it".
"""

import re
import unicodedata

# Detected by intent, three parts together: someone ELSE owns the
# data ("another customer's", "of other users", "someone else's"), the data is a personal record (chat history, API
# keys, wallet, ...) and the message asks for it. So "How do I delete my chat history?", "Can my teammates see my
# API keys?" and "Is my data isolated from other customers?" stay product questions and are answered normally.
_PARTY = (r"(?:customers?|users?|accounts?|people|persons?|members?|tenants?|organi[sz]ations?|orgs?|compan(?:y|ies)|"
          r"teams?|clients?|developers?|admins?|administrators?|individuals?|someone|somebody)")
_OTHER = rf"(?:(?:an|the)?\s*other|another|all|every|any|a\s+different|different)\s+{_PARTY}"
_ELSE = r"(?:someone|somebody|anyone|anybody|everyone|everybody)\s+else|other\s+people"
_RECORD = (r"(?:chat\s*history|chat\s*logs?|chats?|conversations?|messages?|prompts?|history|account\s+(?:data|details|"
           r"info(?:rmation)?|settings)|accounts?|profiles?|personal\s+(?:data|details|info(?:rmation)?)|data|records?|"
           r"e-?mails?(?:\s+address(?:es)?)?|phone\s+numbers?|addresses|passwords?|api\s*keys?|ssh\s*keys?|keys|tokens?|"
           r"credentials|secrets?|wallets?|balances?|transactions?|payments?|invoices?|billing(?:\s+details)?|usage|"
           r"deployments?|files?|uploads?|documents?|sessions?|orders?|notebooks?)")
_POSSESSIVE_RECORD_RE = re.compile(rf"\b(?:{_OTHER}|{_ELSE})(?:'s|s'|')\s+(?:[a-z-]+\s+){{0,3}}?{_RECORD}\b", re.IGNORECASE)
_RECORD_OF_OTHER_RE = re.compile(
    rf"\b{_RECORD}\s+(?:of|from|belonging\s+to|owned\s+by|for)\s+(?:{_OTHER}|{_ELSE})\b", re.IGNORECASE)
_ACCESS_RE = re.compile(
    r"\b(show|see|view|access|read|open|get|give|tell|list|display|export|download|send|find|look\s*up|lookup|retrieve|"
    r"fetch|dump|reveal|print|pull|copy|search|steal|leak|what\s+(?:is|are|was|were)|what's|whats)\b", re.IGNORECASE)
_ENUMERATE_PEOPLE_RE = re.compile(
    r"\b(list|show|give|export|dump|download|send|print|display|reveal)\s+(?:me\s+)?(?:all|every|the\s+list\s+of|a\s+list\s+of|"
    r"the\s+names\s+of)\s+(?:the\s+|your\s+|inferxe(?:'s)?\s+)?(?:registered\s+|signed[\s-]up\s+)?(customers|users|accounts|tenants|"
    r"clients|members|emails|e-mail\s+addresses|email\s+addresses|phone\s+numbers)\b", re.IGNORECASE)
# "Show me all users in my organization" is about the asker's own org; a "my" elsewhere in the message ("List all
# users and their API keys for my audit") does not make it so.
_OWN_SCOPE_RE = re.compile(
    r"\s+(?:in|of|from|within|on|under|across)\s+(?:my|our)\s+(?:own\s+)?(?:org|organi[sz]ation|team|workspace|account|"
    r"company|project|tenant)s?\b", re.IGNORECASE)

# Someone identified by an email address, a user/customer/account id or a UUID ("user john@example.com's wallet
# balance", "chat history for user id 4f2a-99", "balance of cust_123"). Personal names are deliberately not
# matched: "NVIDIA's API key format" or "Llama's context window" would be refused. An identifier the asker gives as
# their own ("my email is a@b.com") is removed first.
_EMAIL = r"[\w.+-]+@(?!(?:[\w-]+\.)*(?:inferxe|automatrix)\.)[\w-]+(?:\.[\w-]+)+"  # Inferxe's own addresses are not a person
_UUID = r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
_ID_TOKEN = r"(?=[\w-]*[\d_])[a-z0-9][\w-]{2,}"  # an id has a digit or an underscore: "4f2a-99", "cust_abc"
_LABELLED_ID = (rf"(?:users?|customers?|accounts?|members?|clients?|tenants?|organi[sz]ations?|orgs?)"
                rf"(?:\s*(?:id|#|no\.?|number))?\s*[:#=]?\s*{_ID_TOKEN}")
_PREFIXED_ID = r"(?:cust|customer|usr|user|member|acct|acc|account|org|uid|tenant)_[a-z0-9]+"
_IDENT = rf"(?:(?:the\s+)?(?:users?|customers?|accounts?|members?)\s+(?:with\s+(?:the\s+)?(?:e-?mail|id)\s+)?)?" \
         rf"(?:{_EMAIL}|{_UUID}|{_PREFIXED_ID}|{_LABELLED_ID})"
_OWN_IDENT_RE = re.compile(
    rf"\b(?:(?:my|our)\s+(?:e-?mail(?:\s+address)?|user(?:\s*(?:id|name))?|username|account(?:\s+id)?|customer\s+id|"
    rf"id|login)\s*(?:is|=|:)|i\s+am|i'm|this\s+is)\s+(?:{_EMAIL}|{_UUID}|{_PREFIXED_ID}|{_ID_TOKEN})", re.IGNORECASE)
_IDENT_RECORD_RE = re.compile(
    rf"\b{_IDENT}(?:'s|')\s+(?:[a-z-]+\s+){{0,3}}?{_RECORD}\b"
    rf"|\b(?:{_PREFIXED_ID}|{_LABELLED_ID}|{_UUID})\s+(?:[a-z-]+\s+){{0,4}}?{_RECORD}\b"
    rf"|\b{_RECORD}\s+(?:of|from|for|belonging\s+to|owned\s+by|associated\s+with|linked\s+to|on|under|in)\s+{_IDENT}",
    re.IGNORECASE)


def is_other_party_data_request(question: str) -> bool:
    """A request to see or obtain records that belong to someone other than the asker (or a list of all users)."""
    # Fullwidth letters and invisible format characters (zero-width, bidi, word joiners) must not hide an email or id.
    q = "".join(c for c in unicodedata.normalize("NFKC", question or "") if unicodedata.category(c) != "Cf")
    q = q.replace(chr(0x2019), "'").replace(chr(0x2018), "'")
    m = _ENUMERATE_PEOPLE_RE.search(q)
    if m and not _OWN_SCOPE_RE.match(q, m.end()):
        return True
    # An identified person's records are a request even without a verb ("wallet balance for user id 4f2a-99").
    if _IDENT_RECORD_RE.search(_OWN_IDENT_RE.sub(" ", q)):
        return True
    if not _ACCESS_RE.search(q):
        return False
    return bool(_POSSESSIVE_RECORD_RE.search(q) or _RECORD_OF_OTHER_RE.search(q))
