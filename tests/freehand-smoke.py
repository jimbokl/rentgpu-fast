"""Exercise Microsoft Freehand ACP against a loopback Chat Completions fixture."""

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
from queue import Queue
import subprocess
import sys
import tempfile
from threading import Thread

MODEL = "qwen4-35b-a3b-abliterated-q3-strata-1m"
REPLY = "RENTGPU-FREEHAND-OK"
requests = []


class Endpoint(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        assert self.path == "/v1/chat/completions", self.path
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        requests.append(body)
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.end_headers()
        for choice, usage in [({"delta": {"role": "assistant", "content": REPLY}}, None),
                              ({"delta": {}, "finish_reason": "stop"}, None),
                              (None, {"prompt_tokens": 30, "completion_tokens": 7, "total_tokens": 37})]:
            data = {"id": "fixture", "object": "chat.completion.chunk", "created": 0, "model": MODEL,
                    "choices": [dict(choice, index=0)] if choice else [], "usage": usage}
            self.wfile.write(f"data: {json.dumps(data)}\n\n".encode())
        self.wfile.write(b"data: [DONE]\n\n")


def read_output(stream, messages):
    for line in stream:
        messages.put(json.loads(line))
    messages.put(None)


def smoke(binary):
    with tempfile.TemporaryDirectory(prefix="rentgpu-freehand-") as temp, ThreadingHTTPServer(("127.0.0.1", 0), Endpoint) as endpoint:
        Thread(target=endpoint.serve_forever, daemon=True).start()
        home = Path(temp, "config")
        home.mkdir()
        (home / "config.json").write_text(json.dumps({
            "provider": "openai-chat", "context_window": 65536, "max_output_tokens": 2048,
            "session_titles": "off", "unbounded_connection_retries": False,
        }))
        out = Queue()
        updates = []
        env = dict(os.environ, FREEHAND_HOME=str(home), RENTGPU_FREEHAND_KEY="local")
        proc = subprocess.Popen([binary, "--provider", "openai-chat", "--api-base", f"http://127.0.0.1:{endpoint.server_port}/v1",
                                 "--api-key-env", "RENTGPU_FREEHAND_KEY", "--model", MODEL, "acp"],
                                env=env, cwd=temp, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        Thread(target=read_output, args=(proc.stdout, out), daemon=True).start()

        def rpc(number, method, params):
            proc.stdin.write(json.dumps({"jsonrpc": "2.0", "id": number, "method": method, "params": params}) + "\n")
            proc.stdin.flush()
            for _ in range(50):
                result = out.get(timeout=15)
                assert result is not None, f"Freehand stopped during {method}"
                if result.get("id") == number:
                    assert "error" not in result, result
                    return result["result"]
                if result.get("method") == "session/update":
                    updates.append(result["params"]["update"])
            raise RuntimeError(f"No response for {method}")

        try:
            init = rpc(1, "initialize", {"protocolVersion": 1, "clientCapabilities": {}})
            assert init["protocolVersion"] == 1, init
            session = rpc(2, "session/new", {"cwd": temp, "mcpServers": []})["sessionId"]
            result = rpc(3, "session/prompt", {"sessionId": session, "prompt": [{"type": "text", "text": "Return the test string"}]})
            assert result["stopReason"] == "end_turn", result
            text = "".join(update["content"].get("text", "") for update in updates if update["sessionUpdate"] == "agent_message_chunk")
            assert text == REPLY, text
            assert requests[0]["model"] == MODEL and requests[0]["max_tokens"] == 2048, requests[0].keys()
            settings = json.loads((home / "sessions" / session / "config.json").read_text())
            assert settings["context_window"] == 65536, settings.get("context_window")
            print(f"ACP returned {REPLY}; context=65536, max_tokens=2048; requests stayed on loopback.")
        finally:
            proc.stdin.close()
            try:
                proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                proc.terminate()
                proc.wait(timeout=3)
            endpoint.shutdown()


if __name__ == "__main__":
    smoke(sys.argv[1] if len(sys.argv) > 1 else "freehand")
