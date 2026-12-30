// Stub for optional `ws` dependency (used only by responses-websocket-connection).
export default class WebSocketStub {
  constructor() { throw new Error("ws module is unavailable in the HND Node bundle"); }
}
export const WebSocket = WebSocketStub;
