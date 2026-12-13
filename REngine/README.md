# REngine

Терминальная оболочка на Rust для локального инференса. Выбирает профиль, проверяет модель через `/v1/models`, выводит поток ответа и метрики, связывает серверы с [RETEST](../RETEST/README.md). Работает и вне BB. За вычисления на GPU отвечает движок выбранного профиля.

Для Qwen4 на RTX 3090 доступна [отдельная сборка Seppia S4](qwen/) с объединённым CUDA-ядром и повторным использованием снимков диалогов. После установки её подхватит `switch qwen` при следующем запуске сервера. [Замеры до и после](../RETEST/reports/3090/qwen-engine.md).

В [экспериментальной сборке](qwen/README.md#собственные-cuda-ядра-rengine) часть работы MoE и DFlash2 выполняют CUDA-ядра REngine. [Сравнение скорости генерации](../RETEST/reports/3090/qwen-decode.md) отдельно учитывает обработку запроса и скорость после первого токена.

[План собственного движка для Qwen4](PLAN.md) описывает переход от отдельных CUDA-ядер к управлению генерацией и самостоятельному серверу. В нём зафиксированы рабочая база S4 и критерии сравнения на RTX 3090.

[Первый спринт](../RETEST/reports/3090/qwen-sprint.md) проверил выбор числа кандидатов DFlash2 на Rust и сравнил S4 с PolyStrata. Эксперименты выключены по умолчанию.

[Профиль Qwen4 для BB через Pi](pi/README.md) поддерживает запуск по запросу и бюджет до 65 000 токенов. [Второй спринт](../RETEST/reports/3090/qwen-ple.md) проверил 16 потоков чтения Engram.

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

## Автоматическая интеграция с Ghidra

После [подготовки RETEST](../RETEST/README.md) выберите локальный сервер, например `use qwen`. Для этого режима REngine разрешает только loopback и отключает HTTP-перенаправления. Убедитесь, что выбранный сервер сам не пересылает запросы во внешнюю сеть. Веса открывает сервер. Ghidra остаётся на компьютере с исходным файлом.

### Из терминала

```powershell
# Имя функции в собственной тестовой сборке
.\start.cmd ghidra .\sample.o --function func0
# Адрес в отображении Ghidra, в том числе внутри функции
.\start.cmd ghidra .\sample.o -f 0x00100000
# Только декомпиляция, работает и с выключенной моделью
.\start.cmd ghidra .\sample.o -f func0 --extract-only
```

Команда сама запускает `analyzeHeadless`. REngine создаёт временный проект в `work/`, импортирует копию файла, находит одну функцию по глобальному C-имени или адресу Ghidra и получает псевдокод, инструкции и архитектуру. Для модели целевая функция обозначается `func0`. Имя файла и весь бинарник в запрос не включаются. В псевдокоде и ассемблере могут оставаться символы и константы. Ответ выводится в терминал. Временный проект удаляется при штатном завершении. Сама Ghidra сохраняет системный журнал.

Установите Ghidra с подходящей JDK. В Windows REngine ищет Ghidra в `C:\tools` и `C:\Program Files\Ghidra`, в Linux в `/opt` и `/usr/local/share`. Если установок несколько, задайте `RENGINE_GHIDRA` с путём к корню нужной версии. Поддерживаются также `GHIDRA_HOME` и `GHIDRA_INSTALL_DIR`. Для Windows избегайте специальных символов cmd в путях установки и репозитория.

### В окне Ghidra

1. Один раз выполните `.\start.cmd install-ghidra`. В `~/ghidra_scripts` появятся [REngineRecover.java](ghidra/REngineRecover.java) и `.rengine-cli-path` с путём к оболочке. После переноса каталога выполните команду ещё раз. Если уже существует другая версия скрипта, установщик прервётся до её замены.
2. Откройте **Window → Script Manager** и нажмите **Refresh**. Найдите `REngineRecover`. Поставьте курсор внутри функции и запустите скрипт. В Script Manager можно назначить клавишу и включить пункт меню **Tools → REngine → Recover current function**.
3. Скрипт использует уже открытый проект и текущую функцию. Он вызывает REngine с профилем, выбранным через `use` или `switch`, и показывает результат отдельно, без правок программы. Для повторного анализа после изменения типов снова запустите скрипт. Для удаления интеграции достаточно убрать оба установленных файла.

Этот режим проверен на собственных функциях x86-64 и AArch64. Обычный импорт требует распознаваемого формата и существующей функции. Для проекта с нестандартной разметкой выберите нужную функцию в уже настроенной Ghidra.

## Восстановление одной функции

Сначала выполните `python prepare.py` в папке RETEST. Скопируйте текст одной функции из окна декомпилятора Ghidra в UTF-8. Команда `recover` запрашивает C, используя тот же шаблон Rosetta, что и в тестах. Можно передать совместимый текст ассемблера и целевое имя вместо `func0`. Сервер получает только переданный текст и промпт. Указывайте локальный профиль для закрытого кода.

```powershell
# Из папки REngine
'int func0(int param_1){return param_1 < 0 ? 0 : param_1;}' | .\start.cmd -p qwen recover
.\start.cmd -p rosetta recover sample.txt --arch x86_64 --asm sample.asm --name func0
```

Команда выводит ответ в терминал. Код автоматически не запускается. Проверьте типы и поведение перед использованием. Метрики потока при перенаправлении вывода остаются в stderr.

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

После [сборки Seppia](../RETEST/README.md#экспериментальная-сборка-seppia-для-rtx-3090) для коротких задач доступны `switch rosetta-native-int8` под Windows и `switch rosetta-seppia-int8` в WSL. Окно этих профилей 16 384 токена. Вариант `switch rosetta-native` запускает сборку Windows с окном 32 768 и кэшем seal2. Для полного сравнения из [отчёта](../RETEST/reports/3090/README.md) выберите `switch rosetta-draft`. Для новой модели с достаточным контекстом можно запустить всю серию командой ниже.

## Проверка модели за один запуск

```powershell
.\start.cmd -p candidate check daily --name v01 --against ..\RETEST\reports\3090\qwen.metrics.jsonl
.\start.cmd -p candidate check series --name v02 --against ..\RETEST\reports\3090\qwen.metrics.jsonl
.\start.cmd compare qwen-daily v01-daily
.\start.cmd compare qwen-local-repair v02-local-repair
```

Команда `daily` проводит отбор на 75 запросах. Для полного замера используйте `series`. Путь к основному файлу метрик определяет имена файлов для остальных наборов. Повторите команду с тем же именем после обрыва. Для нового замера выберите другое имя.

## До 65 000 токенов на рассуждение

```powershell
.\start.cmd switch rosetta-65k
.\start.cmd ask --think65 "Как проверить устойчивость сортировки?"
.\start.cmd check think65-smoke --name ros-long-01
.\start.cmd switch qwen
.\start.cmd ghidra .\sample.o -f func0 --think65
.\start.cmd chat --think65
```

Параметр `--think65` работает с `ask`, `recover`, `ghidra` и `chat`. У Qwen используется уже настроенное большое окно. Для Rosetta переключитесь на `rosetta-65k` с контекстом 81 920 и кэшем Q8. В этом профиле `--think` тоже выбирает большой бюджет. В обычном режиме размышление выключено. Для быстрого восстановления C выбирайте `qwen` или `rosetta-draft`.

REngine отправляет запрос на 65 000 токенов размышления и ставит общий предел 66 536. Разделение этих лимитов зависит от движка. В [пробном замере](../RETEST/reports/3090/ros-pilot65.md) llama.cpp потратил все 66 536 токенов одного задания без видимого текста. Если это произошло, оболочка выдаёт ошибку. При повторе без `--think` и `--think65` модель сразу переходит к ответу.

## Сравнение с прямым запросом к Seppia

[Замеры](../RETEST/reports/3090/README.md#rengine-и-прямой-запрос-к-seppia) и [повторение эксперимента](../RETEST/README.md#накладные-расходы-rengine). Команда `ask --messages` принимает в stdin массив сообщений JSON из полей `role` и `content`. Поддерживаются текстовые сообщения `system`, `user`, `assistant`. Ключ `--stats-json` сохраняет поток видимого текста в stdout и отправляет в stderr JSON со временем до первого токена, первого текста, общей длительностью запроса, счётчиками API и причиной завершения.

```powershell
'[{"role":"system","content":"Answer briefly."},{"role":"user","content":"Return OK."}]' | .\start.cmd ask --messages --stats-json
```

## Разработка

```bash
cargo fmt --check
cargo clippy --locked --release --all-targets -- -D warnings
cargo test --locked --release
```

[Выбор архитектуры и критерии дальнейшей разработки](../RETEST/notes/engine-decision.md).

Для проверки связи с Ghidra без модели выполните в Windows `powershell -NoProfile -File .\test-ghidra.ps1`. Ключ `-Live` дополнительно проверит, что локальная модель возвращает функцию. Для обоих вариантов нужны Ghidra и Clang в WSL.
