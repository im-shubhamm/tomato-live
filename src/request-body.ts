import { fail } from "./core";

// Only schema-declared properties reach business logic. Reject attempts to supply
// identity, authorization or server-managed state, even inside ignored metadata.
type Shape = { properties?: Record<string, Shape>; items?: Shape };
const reserved = new Set(
  "id sub role roles admin isadmin permissions scopes scope token accesstoken authorization secret jwtsecret webhooksecret capacity slotno ridercapacity actorid userid customerid restaurantid riderid orderid offerid assignmentid ownerid status dispatchstatus dispatchdeadline paymentstatus paid ispaid refundreview total version sequence lastseenat createdat updatedat readyat expiresat acceptedat releasedat pickup dropoff assignments offers slots proto prototype constructor".split(
    " ",
  ),
);
export function requestFields(
  value: unknown,
  shape: Shape = {},
  depth = 0,
): unknown {
  if (depth > 40) fail(422, "INVALID_REQUEST_DEPTH");
  if (Array.isArray(value))
    return value.map((v) => requestFields(v, shape.items || {}, depth + 1));
  if (value === null || typeof value !== "object") return value;
  const out: Record<string, unknown> = Object.create(null);
  for (const [key, v] of Object.entries(value)) {
    const allowed = shape.properties && Object.hasOwn(shape.properties, key);
    const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, "");
    if (!allowed && reserved.has(normalized)) fail(422, "PROTECTED_FIELD");
    const child = requestFields(
      v,
      allowed ? shape.properties![key] : {},
      depth + 1,
    );
    if (allowed) out[key] = child;
  }
  return out;
}
