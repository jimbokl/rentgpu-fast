import json
import os
from pathlib import Path
import tempfile

agent_dir = Path(os.environ.get("PI_CODING_AGENT_DIR", Path.home() / ".pi" / "agent"))
agent_dir.mkdir(parents=True, exist_ok=True)
config_path = agent_dir / "models.json"
config = json.loads(config_path.read_text()) if config_path.exists() else {}
providers = config.setdefault("providers", {})
if "teraferma-qwen4" not in providers:
    providers["teraferma-qwen4"] = {
        "baseUrl": "http://127.0.0.1:18098/v1",
        "api": "openai-completions",
        "apiKey": "local",
        "models": [{
            "id": "qwen4-35b-a3b-abliterated-q3-strata-1m",
            "name": "Qwen4 35B · RentGPU Fast · 200K",
            "contextWindow": 204800,
            "maxTokens": 8192,
            "reasoning": False,
            "input": ["text"],
        }],
    }
    with tempfile.NamedTemporaryFile(mode="w", dir=agent_dir, delete=False) as temp:
        json.dump(config, temp, ensure_ascii=False, indent=2)
        temp.write("\n")
    try:
        os.replace(temp.name, config_path)
    finally:
        Path(temp.name).unlink(missing_ok=True)
