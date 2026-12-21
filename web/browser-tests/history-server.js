const port = Number(process.env.HISTORY_TEST_PORT || 5198);
const build = process.env.HISTORY_TEST_BUILD;
if (!build)
  throw new Error("Set HISTORY_TEST_BUILD to an isolated build directory");
const seen = [];
let host, unread, offline = false;
const pages = [];
let holdFirst = false;
const firstPage = new Map();
let mode = "ok",
  clients = new Set(),
  requests = [],
  pending = [];
const sessions = [
  {
    id: 1,
    name: "History",
    secretary: true,
    status: "idle",
    harness: "codex",
    model: "test",
  },
  { id: 2, name: "Other", status: "idle", harness: "codex", model: "test" },
];
Bun.serve({
  port,
  hostname: "127.0.0.1",
  fetch(req, s) {
    let u = new URL(req.url);
    if (u.pathname === "/ws" && offline) return new Response(null, {status:503});
    if (u.pathname === "/ws" && s.upgrade(req)) return;
    if (u.pathname === "/cards") {
      const params = u.searchParams;
      if (params.has("host")) {
        host = params.get("host");
        unread = JSON.parse(params.get("unread"));
        pages.length = 0;
        holdFirst = params.has("race");
        firstPage.clear();
      }
      if (params.has("seen")) unread = unread.filter(id => id !== Number(params.get("seen")));
      if (params.has("offline")) {
        offline = params.get("offline") === "1";
        if (offline) for (const w of clients) w.close();
      }
      return Response.json(pages);
    }
    if (u.pathname === "/seen") return Response.json(seen);
    if (u.pathname === "/control") {
      mode = u.searchParams.get("mode") || mode;
      if (mode === "disconnect") for (const w of clients) w.close();
      if (mode === "release") {
        for (const [w, c] of pending) reply(w, c);
        pending = [];
      }
      return Response.json(requests);
    }
    let f = Bun.file(build + (u.pathname === "/" ? "/index.html" : u.pathname));
    return f.exists().then((ok) => (ok ? new Response(f) : Response.json({})));
  },
  websocket: {
    open(w) {
      clients.add(w);
      if (mode === "replies") w.send(JSON.stringify({type:"hello",replyHost:host ?? "demo",replyCursor:60}));
      else w.send(JSON.stringify({ type: "hello" }));
      w.send(JSON.stringify({ type: "sessions", sessions }));
    },
    close(w) {
      clients.delete(w);
    },
    message(w, data) {
      let c = JSON.parse(data);
      if (c.type === "replySeen") {
        seen.push(c.cursor);
        if (host) unread = unread.filter(id => id !== c.cursor);
      }
      if (c.type === "replies" && host) {
        pages.push(c.after);
        const remaining = unread.filter(id => id > c.after);
        const items = remaining.slice(0, 10).map(cursor => ({cursor, text: host + " " + cursor}));
        const hasMore = remaining.length > items.length;
        const result = JSON.stringify({
          type: "reply", requestId: c.requestId, items, hasMore,
          through: hasMore ? items.at(-1).cursor : 60,
        });
        // Both tabs must start from the same cursor before either can update IndexedDB.
        if (holdFirst) {
          firstPage.set(w, result);
          if (firstPage.size === 2) {
            holdFirst = false;
            for (const [tab, payload] of firstPage) tab.send(payload);
            firstPage.clear();
          }
        } else w.send(result);
        return;
      }
      if (c.type !== "read") {
        w.send(
          JSON.stringify({ type: "reply", requestId: c.requestId, text: "" }),
        );
        return;
      }
      requests.push(c.before ?? null);
      if (mode === "hold" && c.before) {
        pending.push([w, c]);
        return;
      }
      if (mode === "fail" && c.before) {
        w.send(
          JSON.stringify({
            type: "error",
            requestId: c.requestId,
            message: "synthetic failure",
          }),
        );
        return;
      }
      reply(w, c);
    },
  },
});
function reply(w, c) {
  if (c.id === 2) {
    w.send(
      JSON.stringify({
        type: "reply",
        requestId: c.requestId,
        messages: [
          { kind: "user", text: "other session", cursor: 100, images: [] },
        ],
        hasMore: false,
        queue: [],
      }),
    );
    return;
  }
  let end = c.before ? c.before - 1 : 60,
    start = Math.max(1, end - 19);
  let messages = Array.from({ length: end - start + 1 }, (_, i) => ({
    kind:
      mode.startsWith("group") && i >= Number(mode.slice(5) || 0)
        ? "thinking"
        : mode === "replies" ? "agent" : "user",
    text: `${host ?? "synthetic"} ${start + i}`,
    cursor: start + i,
    images: [],
  }));
  if (mode === "bottom" && end === 60) {
    for (let cursor = 52; cursor < 60; cursor++)
      messages[cursor - start] = {kind:"step", tool:"bash", cursor};
    messages[60 - start] = {kind:"agent", text:"Готово. Проверки прошли.", cursor:60};
  }
  w.send(
    JSON.stringify({
      type: "reply",
      requestId: c.requestId,
      messages,
      hasMore: start > 1,
      queue: [],
    }),
  );
}
