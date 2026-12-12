"""Adapted from slavingia/mote at 3af92dc (calendar, recall, MCP). See LICENSE.mote."""
import json
import re
from .upstream import parts, signature


def skills(root, query):
    """Search Markdown on demand. No permanent skill index in the prompt."""
    terms = set(re.findall(r"\w+", query.lower()))
    hits = []
    for path in root.glob("*/SKILL.md"):
        lines = path.read_text().splitlines()
        for start, end in parts(lines, terms | {query.lower()}):
            excerpt = "\n".join(lines[start:end + 1])
            rank = sum(t in excerpt.lower() for t in terms)
            hits.append((-rank, path.parent.name, excerpt[:1200]))
    return "\n\n".join(f"{slug}\n{chunk}" for _, slug, chunk in sorted(hits)[:3]) or "No matching skill."


class Server:
    """One HTTP MCP session per invocation. No global sessions shared by identities."""
    def __init__(self, post):
        self.post, self.n = post, 0
        self.headers = {"Accept": "application/json, text/event-stream"}
        hello = self.rpc("initialize", {"protocolVersion": "2025-06-18", "capabilities": {},
                                        "clientInfo": {"name": "emin", "version": "1"}})
        self.headers["MCP-Protocol-Version"] = hello["protocolVersion"]
        post({"jsonrpc": "2.0", "method": "notifications/initialized"}, self.headers)
        self._tools = None

    def rpc(self, method, params=None):
        self.n += 1
        reply, headers = self.post({"jsonrpc": "2.0", "id": self.n, "method": method,
                                    "params": params or {}}, self.headers)
        if headers.get("Mcp-Session-Id"):
            self.headers["Mcp-Session-Id"] = headers["Mcp-Session-Id"]
        if reply.get("id") != self.n or "error" in reply:
            raise ValueError("MCP error in " + method)
        return reply["result"]

    def tools(self):
        if self._tools is None:
            found, cursor = [], None
            for _ in range(8):
                page = self.rpc("tools/list", {"cursor": cursor} if cursor else {})
                found += page.get("tools", [])
                cursor = page.get("nextCursor")
                if not cursor:
                    break
            self._tools = {t["name"]: t for t in found}
        return self._tools

    def call(self, name, args):
        result = self.rpc("tools/call", {"name": name, "arguments": args or {}})
        parts = [c["text"] if c.get("type") == "text" else f"[{c.get('type')} content]"
                 for c in result.get("content", [])]
        if not parts and "structuredContent" in result:
            parts = [json.dumps(result["structuredContent"])]
        return "\n".join(parts), bool(result.get("isError"))
