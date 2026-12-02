"""Internal subprocess transport. tp-mcp owns the local session and signs requests."""
import asyncio
import json
import re
import sys


async def request(payload):
    from tp_mcp.client import TPClient

    wid = str(payload["id"])
    if not re.fullmatch(r"[A-Za-z0-9-]{1,160}", wid):
        raise ValueError("Invalid workout ID")
    route = "/rx/activity/v1/workouts/"
    method = "post" if "document" in payload else "get"
    path = route + ("save" if method == "post" else wid)
    meta = {}
    async with TPClient() as client:
        account = await client.ensure_athlete_id()
        if not account:
            return {"error": "local_auth_required"}
        # Adapt the two known strength routes to the strength service. The client's
        # ordinary auth and refresh requests still use the original TP service.
        async def strength_request(req):
            if req.url.path == path and req.method.lower() == method:
                req.url = req.url.copy_with(scheme="https", host="api.peakswaresb.com", port=None)
                req.headers["Host"] = "api.peakswaresb.com"
                if method == "post" and payload.get("if_match"):
                    req.headers["If-Match"] = payload["if_match"]

        async def strength_response(response):
            if response.request.url.host == "api.peakswaresb.com":
                meta["http_status"] = response.status_code
                meta["etag"] = response.headers.get("etag")

        client._client.follow_redirects = False
        client._client.event_hooks["request"].append(strength_request)
        client._client.event_hooks["response"].append(strength_response)
        if method == "post":
            doc = payload["document"]
            if (str(doc.get("id")) != wid or str(doc.get("calendarId")) != str(account)
                    or doc.get("workoutType") != "StructuredStrength"):
                return {"error": "wrong_workout_or_calendar"}
            # The ordinary post() helper retries a 401 once. Sending this full
            # document is a one-shot operation even after an expired session.
            result = await client._request("POST", path, json=doc, _retry_on_401=False)
        else:
            result = await client.get(path)
        if not result.success:
            return {**meta, "error": "trainingpeaks_request_failed"}
        doc = result.data.get("data") if isinstance(result.data, dict) else None
        if not isinstance(doc, dict) or str(doc.get("id")) != wid:
            return {**meta, "error": "unexpected_workout_identity"}
        if method == "get" and (str(doc.get("calendarId")) != str(account) or doc.get("workoutType") != "StructuredStrength"):
            return {**meta, "error": "wrong_workout_or_calendar"}
        return {**meta, "document": doc if method == "get" else {"id": doc["id"]}}


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "--lock":
        import fcntl
        import os
        with os.fdopen(os.open(sys.argv[2], os.O_CREAT | os.O_RDWR, 0o600), "r+") as handle:
            fcntl.flock(handle, fcntl.LOCK_EX)
            print("locked", flush=True)
            sys.stdin.buffer.read()
        sys.exit(0)
    try:
        print(json.dumps(asyncio.run(request(json.load(sys.stdin))), allow_nan=False))
    except ImportError:
        print('{"error":"trainingpeaks_client_missing"}')
    except Exception:
        # Only protocol errors leave the subprocess. Avoid including request details.
        print('{"error":"local_trainingpeaks_transport_failed"}')
