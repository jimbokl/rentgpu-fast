import { createServer, request } from "node:http";
import { pipeline } from "node:stream";

export const modelPort = 18098;
export const tunnelPort = 18198;
const inferencePath = /^\/(?:v1\/)?(?:chat\/completions|completions|responses|embeddings|completion)\/?$/;

export function modelProxy() {
  const active = new Set<object>();
  let lastActivity: number | null = null;
  let accepting = false;
  let unavailable = "Qwen4 выключена. Запустите сервер в панели Терафермы в BB.";
  const server = createServer((incoming, outgoing) => {
    if (!accepting) {
      outgoing.writeHead(503, { "Content-Type": "application/json" });
      outgoing.end(JSON.stringify({ error: { message: unavailable } }));
      return;
    }
    const path = incoming.url ?? "/";
    const generation = incoming.method === "POST" && inferencePath.test(path.split("?")[0]);
    const headers = { ...incoming.headers, host: `127.0.0.1:${tunnelPort}` };
    delete headers.authorization;
    const upstream = request({ host: "127.0.0.1", port: tunnelPort, method: incoming.method, path, headers });
    if (generation) active.add(upstream);
    function finish() {
      if (active.delete(upstream)) lastActivity = Date.now();
    }
    upstream.on("error", () => {
      finish();
      if (!outgoing.headersSent) outgoing.writeHead(502);
      outgoing.end();
    });
    upstream.on("response", response => {
      outgoing.writeHead(response.statusCode ?? 502, response.headers);
      pipeline(response, outgoing, () => finish());
    });
    outgoing.on("close", () => { upstream.destroy(); finish(); });
    incoming.pipe(upstream);
  });
  return {
    async listen() {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(modelPort, "127.0.0.1", () => { server.off("error", reject); resolve(); });
      });
    },
    close() { server.close(); server.closeAllConnections(); },
    allow(value: boolean) { accepting = value; },
    setUnavailable(message: string) { unavailable = message; },
    arm() { if (lastActivity === null) lastActivity = Date.now(); },
    reset() { lastActivity = null; },
    activity() { return { active: active.size, lastActivity }; },
  };
}
