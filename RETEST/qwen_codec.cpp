// Use S4's actual GGUF tokenizer, chat template and response parser on the CPU.
// One JSON request per line. Only local RETEST prompts are passed through here.
#include "text/chat.h"
#include <nlohmann/json.hpp>
#include <iostream>
#include <string>
#include <vector>

int main(int argc, char **argv) {
    if (argc != 2) return 2;
    using Json = nlohmann::ordered_json;
    const auto fmt = seppia::text::ChatFormat::load(argv[1]);
    seppia::text::ChatOptions opts;
    opts.enable_thinking = false;
    std::string line;
    while (std::getline(std::cin, line)) {
        const auto req = Json::parse(line);
        Json result;
        if (req.contains("messages")) {
            auto prompt = fmt.render(req.at("messages"), Json(), opts);
            result["ids"] = prompt.ids;
            result["prefix"] = prompt.prefill_ids;
        } else {
            auto ids = req.at("ids").get<std::vector<int32_t>>();
            auto prefix = req.at("prefix").get<std::vector<int32_t>>();
            result["text"] = fmt.parse(ids, prefix).content;
        }
        std::cout << result.dump() << std::endl;
    }
}
