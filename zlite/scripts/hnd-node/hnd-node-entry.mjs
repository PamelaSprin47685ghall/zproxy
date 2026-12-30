// Entry point for the Node 24 HND bundle: install Bun compatibility globals
// before any dependency module touches Bun.* at top level, then boot server.mjs.
import "./shims/bun-global-install.mjs";
import "../../server.mjs";
