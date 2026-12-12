# REngine

Терминальная оболочка на Rust для локального инференса. Выбирает профиль, проверяет модель через `/v1/models`, выводит поток ответа и метрики, связывает серверы с [RETEST](../RETEST/README.md). Работает и вне BB. За вычисления на GPU отвечает движок выбранного профиля.

## Первый запуск

Нужны Rust stable с Cargo и стандартный линкер для платформы. На Windows удобнее запустить [start.cmd](start.cmd). Если исполняемого файла ещё нет, скрипт соберёт его. В меню можно выбрать подключённый профиль, открыть чат, запустить быстрый или полный тест и посмотреть результаты. Переключение движка выделено в отдельное действие.

```powershell
cd REngine
cargo build --locked --release
.\start.cmd status
.\start.cmd use qwen
.\start.cmd ask "Верни только слово READY" --max 16
.\start.cmd chat
.\start.cmd check quick --name qwen-today
.\start.cmd results
.\start.cmd compare qwen-daily qwen-today
```

Команда `use` выбирает доступный сервер и запоминает выбор в `active.local`. Параметр `-p` действует на один вызов. В чате доступны `/clear` и `/exit`. Для многострочного запроса передайте UTF-8 во входной поток `ask`. Параметр `--think` включает профиль размышления. REngine держит историю чата в памяти процесса. Сервер может вести собственные журналы.

```bash
cd REngine
cargo build --locked --release
./target/release/rengine status
./target/release/rengine -p qwen ask --max 2000 < question.txt
```

На этой машине Windows локальные команды используют `REngine/target/release/rengine.exe`. При переносе бинарника задайте `RENGINE_HOME` с адресом папки `REngine`. Для тестов рядом должна лежать папка `RETEST`, Python и среда проверки устанавливаются по [инструкции](../RETEST/README.md).

## Подключить новую модель

1. Запустите нужный OpenAI-совместимый сервер. Проверьте его имя в `GET /v1/models`.
2. Добавьте запись. Имена для запуска должны быть уникальны. Конфигурация сохраняется в игнорируемом Git файле `profiles.local.json`.
3. Пройдите `smoke` и `quick`. Для сравнения сохраните одинаковые настройки и одинаковый набор тестов. При повторном замере задайте новое имя запуска.

```powershell
.\start.cmd add candidate --url http://127.0.0.1:8080/v1 --model my-local-model
.\start.cmd -p candidate check smoke --name trial-01
.\start.cmd -p candidate check quick --name trial-02 --against ..\RETEST\results\qwen-today.metrics.jsonl
.\start.cmd -p candidate check full --name trial-03
```

Для каждого нового API по умолчанию используется `--backend generic`. Этот профиль оставляет выбор режима рассуждения серверу. Для совместимого шаблона можно указать `--backend qwen` или `--backend rosetta`. Для частного API задайте `RETEST_API_KEY` в окружении. Для запросов к встроенным локальным профилям REngine исключает ключ. Храните ключ вне файлов проекта. Внешний сервер получает запросы и код, поэтому выбирайте адрес осознанно.

Команда `compare A B` показывает результаты из локальной или опубликованной таблицы без подключения к модели. Для проверки с исправлениями выполните `check local-repair --name trial-local`.

Команда `check` запускает Python-проверку, используя `RENGINE_PYTHON` или установленный Python. Поле `--against` принимает путь к файлу метрик из текущей папки. Прерванный прогон продолжается с прежним `--name`. Новому сочетанию модели, движка, кванта или параметров давайте отдельное имя.

## Смена модели на одной RTX 3090

```powershell
.\start.cmd switch rosetta
.\start.cmd -p rosetta check quick --name ros-stock
.\start.cmd switch rosetta-draft
.\start.cmd -p rosetta-draft check quick --name ros-draft --against ..\RETEST\results\ros-stock.metrics.jsonl
.\start.cmd switch qwen
```

Команда `switch` вызывает [serve.ps1](../RETEST/serve.ps1) в Windows. Она требует уже установленных весов и рабочего WSL-профиля. На время другого профиля локальный сервер Qwen недоступен. Команда останавливает только опознанный локальный процесс, проверяет занятость, загружает выбранный профиль и сверяет его ID. Для внешних профилей управляйте процессом отдельно. REngine не открывает аренду и не меняет провайдер BB.

## Разработка

```bash
cargo fmt --check
cargo clippy --locked --release --all-targets -- -D warnings
cargo test --locked --release
```

[Выбор архитектуры и критерии дальнейшей разработки](../RETEST/notes/engine-decision.md).
