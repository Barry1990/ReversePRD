import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

const orders = [{ id: 101, orderNo: "SO202612030001", customerId: 201, customerName: "测试客户 A", cargoName: "石灰石", cargoWeight: 30, deptId: 301, status: "READY" }];
const customers = [{ id: 201, name: "测试客户 A" }, { id: 202, name: "测试客户 B" }];
const page = await readFile(new URL("./orders.html", import.meta.url));
const port = Number(process.env.REVERSEPRD_DEMO_PORT || 4173);
export async function handleRequest(req, res) {
  const url = new URL(req.url, "http://127.0.0.1");
  function json(data, status = 200) {
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify(data));
  }
  async function body() {
    let raw = "";
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > 65536) throw Error("请求太大");
    }
    return JSON.parse(raw);
  }
  try {
    if (url.pathname === "/" || url.pathname === "/orders") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return res.end(page);
    }
    if (url.pathname === "/api/customers/options") return json({ code: 0, data: customers });
    if (url.pathname === "/api/heartbeat") return json({ code: 0 });
    if (url.pathname === "/api/orders" && req.method === "GET") {
      const keyword = url.searchParams.get("keyword") || "";
      const page = Number(url.searchParams.get("page") || 1);
      const result = orders.filter(order => order.orderNo.includes(keyword) || order.customerName.includes(keyword));
      return json({ code: 0, data: { records: result.slice((page - 1) * 5, page * 5), total: result.length } });
    }
    if (url.pathname === "/api/orders" && req.method === "POST") {
      const { customerId, cargoName, cargoWeight, transportMode, carrier } = await body();
      const customer = customers.find(item => item.id === customerId);
      if (!customer || cargoWeight > 100) return json({ code: 42201, message: "单笔货量不能超过 100 吨。" });
      const id = orders.at(-1).id + 1;
      const order = { id, orderNo: "SO20261203" + String(id - 100).padStart(4, "0"), customerId, customerName: customer.name,
        cargoName, cargoWeight, deptId: 301, transportMode, carrier, status: "READY" };
      orders.push(order);
      return json({ code: 0, data: { id, orderNo: order.orderNo } });
    }
    if (url.pathname === "/api/dispatches" && req.method === "POST") {
      const { orderId } = await body();
      const order = orders.find(item => item.id === orderId);
      if (!order) return json({ code: 40401, message: "未找到订单。" });
      order.status = "DISPATCHED";
      return json({ code: 0, data: { orderId, status: order.status } });
    }
    return json({ code: 404 }, 404);
  } catch {
    return json({ code: 400 }, 400);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  createServer(handleRequest).listen(port, "127.0.0.1", () => console.log("ReversePRD demo http://127.0.0.1:" + port + "/orders"));
}
