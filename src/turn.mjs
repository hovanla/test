// Turn Station - Số thứ tự trạm
// Sử dụng Cloudflare Workers + Durable Objects

import HTML from "./turn.html";

function generateUID() {
  const chars = 'abcdef0123456789';
  let result = '';
  for (let i = 0; i < 64; i++) {
    result += chars[Math.floor(Math.random() * chars.length)];
  }
  return result;
}

async function handleErrors(request, func) {
  try {
    return await func();
  } catch (err) {
    return new Response(err.stack, { status: 500 });
  }
}

export default {
  async fetch(request, env) {
    return await handleErrors(request, async () => {
      let url = new URL(request.url);
      let path = url.pathname.slice(1).split('/');

      // API endpoint: POST /api/turn
      if (path[0] === 'api' && path[1] === 'turn' && !path[2]) {
        return handleTurnApi(request, env);
      }

      // API: GET /api/station/:uid - lookup station by UID
      if (path[0] === 'api' && path[1] === 'station' && path[2]) {
        return handleStationLookup(path[2], env);
      }

      // WebSocket: /api/room/:id/websocket
      if (path[0] === 'api' && path[1] === 'room' && path[2] && path[3] === 'websocket') {
        return handleStationWebSocket(path[2], request, env);
      }

      // Trang hiển thị theo UID (64 ký tự hex)
      if (path[0] && path[0].length === 64 && /^[a-f0-9]+$/.test(path[0])) {
        return new Response(HTML, { headers: { "Content-Type": "text/html;charset=UTF-8" } });
      }

      // Trang chủ
      if (!path[0]) {
        return new Response("Turn Station API. Use /api/turn to update or /<uid> to view.", {
          headers: { "Content-Type": "text/plain;charset=UTF-8" }
        });
      }

      return new Response("Not found", { status: 404 });
    });
  }
}

async function handleTurnApi(request, env) {
  if (request.method !== 'POST') {
    return new Response("Method not allowed", { status: 405 });
  }

  let data;
  try {
    data = await request.json();
  } catch {
    return new Response("Invalid JSON", { status: 400 });
  }

  if (!data.id) {
    return new Response("Missing id", { status: 400 });
  }

  // Lấy hoặc tạo station
  let stationId = env.stations.idFromName(data.id);
  let station = env.stations.get(stationId);

  let response = await station.fetch(new Request("https://dummy/update", {
    method: "POST",
    body: JSON.stringify(data)
  }));

  // Nếu tạo mới, lưu mapping uid -> id vào registry
  let result = await response.clone().json();
  if (result.isNew && result.uid) {
    let registryId = env.stations.idFromName("__registry__");
    let registry = env.stations.get(registryId);
    await registry.fetch(new Request("https://dummy/register", {
      method: "POST",
      body: JSON.stringify({ uid: result.uid, id: data.id })
    }));
  }

  return response;
}

// Tìm station theo UID
async function handleStationLookup(uid, env) {
  console.log(env)
  let registryId = env.stations.idFromName("__registry__");
  let registry = env.stations.get(registryId);
  
  let response = await registry.fetch(new Request(`https://dummy/lookup/${uid}`));
  return response;
}

// Route WebSocket đến đúng station
async function handleStationWebSocket(stationId, request, env) {
  let id = env.stations.idFromName(stationId);
  let station = env.stations.get(id);
  
  let newUrl = new URL(request.url);
  newUrl.pathname = "/websocket";
  
  return station.fetch(newUrl, request);
}

// Durable Object cho mỗi trạm
class TurnStation {
  constructor(state) {
    this.state = state;
    this.storage = state.storage;
    this.sessions = new Map();

    // Khôi phục WebSocket sessions từ hibernation
    this.state.getWebSockets().forEach((ws) => {
      this.sessions.set(ws, {});
    });
  }

  async fetch(request) {
    let url = new URL(request.url);

    // Registry: đăng ký mapping uid -> id
    if (url.pathname === '/register') {
      let { uid, id } = await request.json();
      await this.storage.put(`uid:${uid}`, id);
      return new Response("OK");
    }

    // Registry: lookup uid -> id
    if (url.pathname.startsWith('/lookup/')) {
      let uid = url.pathname.slice(8);
      let stationId = await this.storage.get(`uid:${uid}`);
      if (stationId) {
        return new Response(JSON.stringify({ id: stationId }), {
          headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" }
        });
      }
      return new Response(JSON.stringify({ error: "Not found" }), {
        status: 404,
        headers: { "Content-Type": "application/json" }
      });
    }

    if (url.pathname === '/update') {
      return this.handleUpdate(request);
    }

    if (url.pathname === '/websocket') {
      if (request.headers.get("Upgrade") !== "websocket") {
        return new Response("Expected websocket", { status: 400 });
      }
      let pair = new WebSocketPair();
      await this.handleSession(pair[1]);
      return new Response(null, { status: 101, webSocket: pair[0] });
    }

    if (url.pathname === '/data') {
      let stationData = await this.getStationData();
      return new Response(JSON.stringify(stationData), {
        headers: { "Content-Type": "application/json" }
      });
    }

    return new Response("Not found", { status: 404 });
  }

  async getStationData() {
    return {
      id: await this.storage.get("id") || "",
      name: await this.storage.get("name") || "",
      uid: await this.storage.get("uid") || "",
      text1: await this.storage.get("text1") || "",
      text2: await this.storage.get("text2") || "",
      order1: await this.storage.get("order1") || "",
      order2: await this.storage.get("order2") || ""
    };
  }

  async handleUpdate(request) {
    let data = await request.json();

    // Kiểm tra station đã tồn tại chưa
    let existingUid = await this.storage.get("uid");
    let isNew = !existingUid;

    if (isNew) {
      // Tạo mới station
      let uid = generateUID();
      await this.storage.put("uid", uid);
      await this.storage.put("id", data.id);
      await this.storage.put("name", data.name || data.id);
    }

    // Cập nhật các trường nếu có
    if (data.text1 !== undefined) await this.storage.put("text1", data.text1);
    if (data.text2 !== undefined) await this.storage.put("text2", data.text2);
    if (data.order1 !== undefined) await this.storage.put("order1", data.order1);
    if (data.order2 !== undefined) await this.storage.put("order2", data.order2);
    if (data.name !== undefined) await this.storage.put("name", data.name);

    let stationData = await this.getStationData();

    // Broadcast đến tất cả clients
    this.broadcast(stationData);

    return new Response(JSON.stringify({ ...stationData, isNew }), {
      headers: {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*"
      }
    });
  }

  async handleSession(webSocket) {
    this.state.acceptWebSocket(webSocket);
    this.sessions.set(webSocket, {});

    // Gửi data hiện tại cho client mới
    let stationData = await this.getStationData();
    webSocket.send(JSON.stringify(stationData));
  }

  async webSocketMessage(webSocket, msg) {
    if (msg === 'ping') {
      webSocket.send('pong');
    }
  }

  async webSocketClose(webSocket) {
    this.sessions.delete(webSocket);
  }

  async webSocketError(webSocket) {
    this.sessions.delete(webSocket);
  }

  broadcast(data) {
    let message = JSON.stringify(data);
    this.sessions.forEach((_, ws) => {
      try {
        ws.send(message);
      } catch {
        this.sessions.delete(ws);
      }
    });
  }
}

// Export với tên theo yêu cầu Cloudflare
export { TurnStation as "next-turn_station" };
