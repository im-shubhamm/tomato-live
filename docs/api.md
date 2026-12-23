# HTTP contract and curl reference

Use the generated [OpenAPI file](openapi.json) for import into Postman or Insomnia and for schema details. All request bodies are JSON. The docs UI is served from the local image. Set B to the actual service base URL. The following shell session uses jq, openssl and curl. Keep credentials in shell variables. Running the last tracking command in another terminal allows later transitions to appear live.

```sh
B=http://127.0.0.1:4318
curl -fsS "$B/health/live"
curl -fsS "$B/health/ready"
curl -fsS "$B/docs"
curl -fsS "$B/openapi.json"
actors=$(curl -fsS "$B/api/eval/actors" --json '{"riders":1,"restaurants":1,"customers":1,"near":{"lat":12.9716,"lng":77.5946},"rider_capacity":2}')
C=$(jq -r '.customers[0].token' <<<"$actors")
K=$(jq -r '.restaurants[0].token' <<<"$actors")
R=$(jq -r '.riders[0].token' <<<"$actors")
kid=$(jq -r '.restaurants[0].id' <<<"$actors")
rid=$(jq -r '.riders[0].id' <<<"$actors")
order=$(curl -fsS "$B/api/orders" -H "Authorization: Bearer $C" -H "Idempotency-Key: $(uuidgen)" --json "{\"restaurant_id\":\"$kid\",\"total\":1299}")
oid=$(jq -r .id <<<"$order")
total=$(jq -r .total <<<"$order")
curl -fsS "$B/api/orders/$oid" -H "Authorization: Bearer $C"
curl -fsS "$B/api/riders/$rid/location" -H "Authorization: Bearer $R" --json '{"lat":12.9716,"lng":77.5946}'
# WEBHOOK_SECRET must match the isolated target. Sign these exact bytes without a trailing newline.
t=$(date +%s)
raw=$(jq -cn --arg id "$(uuidgen)" --arg order "$oid" --argjson amount "$total" '{id:$id,type:"payment.succeeded",data:{order_id:$order,amount:$amount}}')
sig=$(printf '%s.%s' "$t" "$raw" | openssl dgst -sha256 -hmac "$WEBHOOK_SECRET" | awk '{print $NF}')
curl -fsS "$B/api/payments/webhook" -H 'Content-Type: application/json' -H "X-Signature: t=$t,v1=$sig" --data-binary "$raw"
for state in ACCEPTED READY; do
  curl -fsS "$B/api/orders/$oid/status" -H "Authorization: Bearer $K" --json "{\"status\":\"$state\"}"
done
curl -fsS "$B/api/riders/$rid/offers" -H "Authorization: Bearer $R"
off=$(curl -fsS "$B/api/riders/$rid/offers" -H "Authorization: Bearer $R" | jq -r --arg o "$oid" '.offers[]|select(.order_id==$o)|.offer_id')
# If empty, poll again. The worker runs independently.
curl -fsS "$B/api/riders/$rid/offers/$off/accept" -H "Authorization: Bearer $R" --json '{}'
curl -fsS "$B/api/support/ask" -H "Authorization: Bearer $C" --json "{\"order_id\":\"$oid\",\"question\":\"Why is it late?\"}"
curl -N "$B/api/orders/$oid/track" -H "Authorization: Bearer $C"
for state in PICKED_UP DELIVERED; do
  curl -fsS "$B/api/orders/$oid/status" -H "Authorization: Bearer $R" --json "{\"status\":\"$state\"}"
done
ADMIN_TOKEN=$(scripts/compose.sh exec -T -e ADMIN_BOOTSTRAP=1 api node dist/main.js admin)
curl -fsS "$B/api/admin/delays?page=0" -H "Authorization: Bearer $ADMIN_TOKEN"
curl -fsS "$B/api/admin/metrics" -H "Authorization: Bearer $ADMIN_TOKEN"
curl -fsS "$B/api/admin/zones" -H "Authorization: Bearer $ADMIN_TOKEN"
```

Evaluator actor counts include zero. Each request creates new distinct actors. The script uses random IDs, a 24-hour token TTL, default rider capacity 2, deterministic profile offsets and first-ping eligibility. Order creation accepts total or items with positive quantity and an optional price or unit_price. It checks both values if provided and snapshots both endpoints. Body limit is 64 KiB. A client may supply recorded_at in UTC or with an offset and a nonnegative sequence. Recorded times more than five seconds in the future are rejected.

The stream sends snapshot, payment, status, assigned, location, eta and terminal events. Each data object includes the per-order version. Reconnect with a numeric Last-Event-ID. Browser clients can read a bearer-authenticated fetch response with a ReadableStream reader. Native EventSource can use the tracking-only access_token query parameter. The Authorization header takes precedence. The application removes the token from request URLs before routing and logs only allowlisted diagnostic fields. Check upstream access-log redaction before using a real query credential through a new host. A heartbeat comment is safe to ignore.

Errors have one top-level error object containing code, message, request_id and details. Validation details identify field paths. HTTP 400 covers malformed JSON and missing idempotency keys, 401 covers invalid JWTs and webhook signatures, 403 covers role denial, and 404 covers inaccessible orders or unknown resources. Business conflicts use 409 including replay, idempotency mismatch, offline rider, stale offer and invalid transition. Size, media and schema failures use 413, 415 and 422. Rate limiting uses 429 with Retry-After in seconds. Readiness uses 503 for a missing worker. Request IDs also appear in X-Request-ID.

The webhook accepts one t and one v1 field in that order. Timestamp tolerance is ±300 seconds. It binds the signature to timestamp, literal dot and raw bytes, checks the 64-digit hex digest in constant time, then parses the event. Provider event ID and order payment are independently unique. Repeated event IDs and distinct IDs paying an already paid order receive 409. A paid cancellation requires refund review.

### Minimal create bodies

A customer can send only `{"restaurant_id":"<uuid>","total":1299}` with its bearer token and Idempotency-Key. The API uses the customer's seeded dropoff. No item price or delivery_location is required in this form. With items, every line needs a name and positive integer quantity. Omitted price and unit_price default to **100 minor units per item** for mock pricing. Two unpriced items plus three items priced at seven yield a returned total of 221. Omitting delivery_location uses the seeded dropoff. Invalid explicit prices (including null, zero, fractions or negatives), conflicting aliases, mismatched totals and orders without items or a total return 422.

Expired dispatch leaves the order READY and sets dispatch_status to FAILED. Otherwise dispatch_status is null. At the deadline pending offers disappear and acceptance closes. The worker releases the hold, closes the job, records refund review for paid orders and emits dispatch_failed on the open tracking stream. Admin/delays exposes the failure. An admin can cancel the order, emitting the terminal event.

Undeclared request fields are discarded. Extra identity, authorization, assignment, payment and other protected state fields return 422, including inside extension metadata. Recognized fields retain their schema validation.
