const id = "661f85c0-250a-482b-8578-80db6fb09e91";
const restaurant = "3f995f81-8fdc-4e25-af40-6fb63fe73162";
const point = { lat: 12.9716, lng: 77.5946 };
const placed = {
  id,
  status: "PLACED",
  dispatch_status:null,
  total: 1299,
  payment_status: "UNPAID",
  rider_id: null,
  eta_seconds: null,
};
export const requests: Record<string, unknown> = {
  provisionActors: {
    riders: 100,
    restaurants: 5,
    customers: 200,
    near: point,
    rider_capacity: 2,
  },
  createOrder: {
    restaurant_id: restaurant,
    items: [{ name: "Pizza", quantity: 1, price: 1299 }],
    delivery_location: point,
  },
  changeStatus: { status: "ACCEPTED" },
  paymentWebhook: {
    id: "evt_1",
    type: "payment.succeeded",
    data: { order_id: id, amount: 1299 },
  },
  pingRider: point,
  askSupport: { order_id: id, question: "Why is it late?" },
};
export const examples: Record<string, unknown> = {
  live: { live: true },
  ready: { ready: true, worker_at: "2026-01-01T00:00:00Z" },
  provisionActors: {
    riders: [{ id, token: "example-token", capacity: 2 }],
    restaurants: [],
    customers: [],
  },
  createOrder: placed,
  getOrder: placed,
  changeStatus: { ...placed, status: "ACCEPTED", payment_status: "PAID" },
  paymentWebhook: { ...placed, payment_status: "PAID" },
  listOffers: { offers: [{ offer_id: restaurant, order_id: id }] },
  pingRider: { server_timestamp: "2026-01-01T00:00:00Z", applied: true },
  acceptOffer: {
    offer_id: restaurant,
    order_id: id,
    rider_id: "4231ff11-b974-4807-ba57-e0aa88b11d60",
    status: "READY",
  },
  trackOrder:
    "id: 1\nevent: snapshot\ndata: " +
    JSON.stringify({ ...placed, version: 1 }) +
    "\n\n",
  askSupport: {
    order_id: id,
    status: "PLACED",
    answer: "Payment is pending.",
    as_of: "2026-01-01T00:00:00Z",
    delay_reason: "PAYMENT_PENDING",
    eta_seconds: null,
    evidence: [
      {
        tool: "classify_delay",
        reason: "PAYMENT_PENDING",
        target_exceeded: false,
      },
    ],
    mode: "deterministic",
  },
  adminDelays: { page: 0, counts: {}, orders: [] },
  zonePressure: { zones: [] },
  metrics: {
    workers: "2",
    queue_lag_seconds: "0",
    stale_positions: "0",
    held_slots: "0",
  },
};
export const errors: Record<number, string> = {
  400: "INVALID_JSON",
  401: "INVALID_TOKEN",
  403: "FORBIDDEN",
  404: "ORDER_NOT_FOUND",
  409: "INVALID_TRANSITION",
  413: "BODY_TOO_LARGE",
  415: "UNSUPPORTED_MEDIA",
  422: "VALIDATION_FAILED",
  429: "RATE_LIMITED",
  500: "INTERNAL_ERROR",
  503: "WORKER_UNAVAILABLE",
};
