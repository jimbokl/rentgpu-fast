import argparse
import json
import os
from pathlib import Path
import tempfile

def write_config(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as temp:
        json.dump(value, temp, ensure_ascii=False, indent=2)
        temp.write("\n")
    try:
        os.replace(temp.name, path)
    finally:
        Path(temp.name).unlink(missing_ok=True)


parser = argparse.ArgumentParser()
parser.add_argument("--context", type=int, choices=(32768, 65536, 131072, 204800, 409600, 1048576))
parser.add_argument("--max-tokens", type=int)
parser.add_argument("--profile", choices=("seppia-dflash2", "rosetta"))
args = parser.parse_args()
if (args.context is None) != (args.max_tokens is None):
    parser.error("--context and --max-tokens must be set together")
if args.max_tokens is not None and not 128 <= args.max_tokens <= 98304:
    parser.error("max tokens must be in [128, 98304]")
if args.max_tokens is not None and args.max_tokens >= args.context:
    parser.error("max tokens must be smaller than context")
seppia_windows = {204800: "200K", 409600: "400K", 1048576: "1M"}
if args.profile == "seppia-dflash2" and args.context not in seppia_windows:
    parser.error("Seppia DFlash2 requires a context of 204800, 409600 or 1048576")

agent_dir = Path(os.environ.get("PI_CODING_AGENT_DIR", Path.home() / ".pi" / "agent"))
agent_dir.mkdir(parents=True, exist_ok=True)
config_path = agent_dir / "models.json"
config = json.loads(config_path.read_text()) if config_path.exists() else {}
providers = config.setdefault("providers", {})
model_id = "qwen4-35b-a3b-abliterated-q3-strata-1m"
seppia_provider = "rentgpu-seppia-dflash2"
changed = False
for provider_id, path, title in (
    ("teraferma-qwen4", "/v1", "Qwen4 35B · RentGPU Fast"),
    (seppia_provider, "/seppia-dflash2/v1", "Qwen4 35B · Seppia DFlash2 · 200K"),
):
    if provider_id in providers:
        continue
    providers[provider_id] = {
        "baseUrl": f"http://127.0.0.1:18098{path}",
        "api": "openai-completions",
        "apiKey": "local",
        "models": [{
            "id": model_id,
            "name": title,
            "contextWindow": 204800,
            "maxTokens": 8192,
            "reasoning": False,
            "input": ["text"],
        }],
    }
    changed = True

rosetta = {
    "baseUrl": "http://127.0.0.1:18098/rosetta/v1", "api": "openai-completions", "apiKey": "local",
    "models": [{
        "id": "rosetta-inkling2-mini-q5-k-m", "name": "Rosetta · Inkling-2-Mini · Q5 · 32K",
        "contextWindow": 32768, "maxTokens": 8192, "reasoning": False, "input": ["text"],
    }],
}
if "rentgpu-rosetta" not in providers:
    providers["rentgpu-rosetta"] = rosetta
    changed = True
if args.profile == "rosetta":
    if (args.context, args.max_tokens) != (32768, 8192):
        parser.error("Rosetta requires 32768 context and 8192 output")
    if changed:
        write_config(config_path, config)
    raise SystemExit(0)

if args.context is not None:
    provider = providers["teraferma-qwen4"]
    model = next((entry for entry in provider.get("models", []) if entry.get("id") == model_id), None)
    if model is not None:
        display = model.get("name")
        if isinstance(display, str) and display.endswith(" · 200K") and args.context != 204800:
            model["name"] = display.removesuffix(" · 200K")
            changed = True
        if model.get("contextWindow") != args.context or model.get("maxTokens") != args.max_tokens:
            model.update(contextWindow=args.context, maxTokens=args.max_tokens)
            changed = True
    if args.profile == "seppia-dflash2":
        model = next((entry for entry in providers[seppia_provider].get("models", []) if entry.get("id") == model_id), None)
        if model is not None:
            window = seppia_windows[args.context]
            desired = dict(name=f"Qwen4 35B · Seppia DFlash2 · {window}", contextWindow=args.context, maxTokens=args.max_tokens)
            if any(model.get(key) != value for key, value in desired.items()):
                model.update(desired)
                changed = True

if changed:
    write_config(config_path, config)

freehand_path = Path.home() / ".local" / "share" / "rentgpu-fast" / "freehand" / "data" / "config.json"
if args.context is not None or not freehand_path.exists():
    freehand = json.loads(freehand_path.read_text()) if freehand_path.exists() else {}
    desired = dict(provider="openai-chat", model=model_id, context_window=args.context or 204800,
                   max_output_tokens=args.max_tokens or 8192)
    if not freehand_path.exists() or any(freehand.get(key) != value for key, value in desired.items()):
        freehand.update(desired)
        freehand.setdefault("unbounded_connection_retries", False)
        write_config(freehand_path, freehand)

opencode_path = freehand_path.parent.parent.parent / "opencode" / "config" / "opencode.json"
if args.context is not None or not opencode_path.exists():
    opencode = {
        "autoupdate": False,
        "enabled_providers": ["rentgpu"],
        "model": f"rentgpu/{model_id}",
        "small_model": f"rentgpu/{model_id}",
        "provider": {
            "rentgpu": {
                "npm": "@ai-sdk/openai-compatible",
                "name": "RentGPU Fast",
                "options": {"baseURL": "http://127.0.0.1:18098/v1", "apiKey": "local"},
                "models": {
                    model_id: {
                        "name": "Qwen4 35B · RentGPU Fast",
                        "tool_call": True,
                        "limit": {"context": args.context or 204800, "output": args.max_tokens or 8192},
                    },
                },
            },
        },
    }
    if not opencode_path.exists() or json.loads(opencode_path.read_text()) != opencode:
        write_config(opencode_path, opencode)
