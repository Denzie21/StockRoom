import http from "k6/http";
import { check } from "k6";
import { Counter } from "k6/metrics";

const reserved = new Counter("reserved_orders");
const rejected = new Counter("sold_out");
export const options = {
  scenarios: { orders: { executor: "per-vu-iterations", vus: 100, iterations: 1, maxDuration: "1m" } },
  thresholds: {
    http_reqs: ["count==100"], checks: ["rate==1"], http_req_failed: ["rate==0"],
    reserved_orders: ["count==10"], sold_out: ["count==90"],
  },
};

export default function () {
  const sku = __ENV.TEST_SKU;
  const orderKey = sku + "-" + __VU;
  const r = http.post(__ENV.TEST_URL, JSON.stringify({ orderKey, sku, quantity: 1 }), {
    headers: { Authorization: "Bearer " + __ENV.TEST_TOKEN, "Content-Type": "application/json" },
    responseCallback: http.expectedStatuses(201, 409),
    redirects: 0,
  });
  const ok = r.status === 201 && r.json("order.status") === "RESERVED" &&
    r.json("order.sku") === sku && r.json("order.orderKey") === orderKey;
  const empty = r.status === 409 && r.json("error") === "OUT_OF_STOCK";
  reserved.add(ok ? 1 : 0);
  rejected.add(empty ? 1 : 0);
  check(r, { "reserved or correctly sold out": () => ok || empty });
}
