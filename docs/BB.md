# BB. Возможности, инструкции и плагины

Проверено 12 декабря 2026 года по сайту BB, официальному репозиторию и CLI 0.52.0 на Mac.

BB объединяет чаты кодинг-агентов, Git-окружения, терминалы и инструменты в одном рабочем пространстве. Сервер BB ведёт сессии, а агенты и команды работают на выбранной машине. Настольное приложение доступно для macOS, Windows и Linux. Веб- и мобильные клиенты подключаются к работающему серверу. [Сайт BB](https://getbb.app/) · [Официальный репозиторий](https://github.com/get-bb/bb) · [Удалённая работа](https://getbb.app/guides/work-from-anywhere)

## Как устроена работа

| Что | Как используется |
| --- | --- |
| Проект и окружение | Проект связан с репозиторием. Чат запускается в существующем checkout или отдельном Git worktree. Несколько чатов могут работать в одном окружении. Для настройки и очистки worktree служат `.bb-env-setup.sh` и `.bb-env-teardown.sh` из `bb guide environments`. [Гайд по worktree](https://getbb.app/guides/remote-dev-servers) |
| Чат и провайдер | У чата есть агент и модель. BB поддерживает Claude Code, Codex, Cursor, OpenCode, Pi и другие агенты. Дополнительные CLI можно подключать через Agent Client Protocol (ACP). Для встроенных провайдеров набор моделей зависит от установленного CLI и его учётной записи. [Поддерживаемые агенты](https://getbb.app/claude-code-parallel-agents) · [Протокол моста провайдера](https://github.com/get-bb/bb/blob/main/docs/provider-bridge-protocol.md) |
| Параллельная работа | Агент может запустить дочерний чат, передать задание и получать состояние дочернего чата. Человек может открыть оба в split view, ответить на вопрос и продолжить работу в любом из них. [Гайд по оркестрации](https://getbb.app/guides/orchestrate-coding-agents) |
| Машины и терминалы | Подключённые машины дают свои checkout, worktree и терминалы. Терминал окружения продолжает работать после закрытия его вкладки. BB Connect даёт доступ к приложению и позволяет отдельно предоставить доступ к порту dev-сервера. [Удалённые dev-серверы](https://getbb.app/guides/remote-dev-servers) · [Настройка подключения](https://github.com/get-bb/bb/blob/main/docs/configuration.md) |
| Браузер | Плагин Browser Automation управляет вкладкой встроенного браузера или headless-браузером на подключённой машине. Agent Annotations добавляет к запросу комментарий к выбранному элементу интерфейса. [Browser Automation](https://getbb.app/marketplace/browser-automation) · [Agent Annotations](https://getbb.app/marketplace/agent-annotations) |
| Расписания и процессы | Automations запускает чат, отправляет сообщение в существующий чат или исполняет скрипт по расписанию. Workflows описывает многошаговый процесс в JavaScript, распределяет задания между чатами и хранит состояние выполнения. [Automations](https://getbb.app/marketplace/automations) · [Workflows](https://getbb.app/marketplace/workflows) |

В 0.52.0 появились **bb harness**, агент внутри BB Server, и **MCP connections**, общие подключения инструментов MCP для поддерживаемых агентов с настройками доступа. Оба эксперимента выключены по умолчанию и доступны в **Settings → Experiments**. Отдельный встроенный плагин **MCP server** даёт внешним клиентам доступ к командам BB. [Что нового в 0.52.0](https://getbb.app/changelog) · [MCP server](https://getbb.app/marketplace/bb--mcp)

## Официальные инструкции

| Задача | Что показывает инструкция | Читать |
| --- | --- | --- |
| Организовать работу нескольких агентов | Родительский и дочерний чаты, независимая проверка, менеджер повторяющихся задач и Workflows | [Orchestrate your coding agents](https://getbb.app/guides/orchestrate-coding-agents) |
| Запустить агента по расписанию | Одноразовые и повторяющиеся запуски, история выполнений, уведомления | [Run an agent on a schedule](https://getbb.app/guides/run-an-agent-on-a-schedule) |
| Проверить веб-приложение | Браузер на нужной машине, проверка поведения приложения и комментарии к конкретным элементам | [Let your coding agent use a browser](https://getbb.app/guides/agent-browser) |
| Собрать данные с сайтов | Работа со страницами в desktop или headless-режиме, отчёт со ссылками на источники | [Get research and reports from any site](https://getbb.app/guides/agent-browser-for-work) |
| Поднять dev-сервер на ветку | Отдельный worktree, настройка своих портов, запуск процесса и доступ через BB Connect | [Run a dev server for every branch](https://getbb.app/guides/remote-dev-servers) |
| Продолжить работу с телефона | Подключение к BB Server, мобильный клиент, уведомления и состояние домашней машины | [Keep working from anywhere](https://getbb.app/guides/work-from-anywhere) |

Гайды содержат **Copy for agent** с готовым запросом для соответствующей задачи. За точным синтаксисом команд установленной версии обращайтесь к `bb guide`, за актуальными изменениями — к [Changelog](https://getbb.app/changelog). Конфигурация сервера, хранилищ, подключений и плагинов описана в [Configuration](https://github.com/get-bb/bb/blob/main/docs/configuration.md).

## Плагины, навыки и инструкции

Плагины можно искать в **Plugins** на боковой панели и управлять установленными в **Settings → Installed plugins**. Источники включают встроенные плагины, официальный каталог, `bb-community`, сторонние каталоги, Git, npm и локальные папки. Встроенные плагины уже поставляются с BB и могут быть выключены. Часть официальных плагинов устанавливается отдельно. Для community- и сторонних записей BB показывает источник и запрашивает подтверждение установки. Записи сообщества публикуются без проверки BB, а серверная часть плагина исполняется с доверием процесса BB Server. [Marketplace](https://getbb.app/marketplace) · [Источники установки](https://github.com/get-bb/bb/blob/main/packages/templates/src/templates/bb-guide-plugins.md) · [Конфигурация плагинов](https://github.com/get-bb/bb/blob/main/docs/configuration.md)

Каталог делит расширения на 15 категорий. Есть содержимое чатов, агенты и провайдеры, управление чатами, токены и лимиты, темы, редакторы, задачи и процессы, код и ревью, утилиты, память и контекст, уведомления, командная строка, облако и окружения, безопасность и разработка плагинов. [Категории Marketplace](https://getbb.app/marketplace/publish) · [Машиночитаемый каталог](https://getbb.app/marketplace/v2/marketplace.json)

| Плагин | Источник | Для чего |
| --- | --- | --- |
| [Automations](https://getbb.app/marketplace/automations) | Встроенный | Разовые и периодические запуски агента или сценария, история запусков |
| [Workflows](https://getbb.app/marketplace/workflows) | Встроенный | JavaScript-процессы с несколькими агентами, фазами и возобновлением выполнения |
| [Browser Automation](https://getbb.app/marketplace/browser-automation) | Официальный | Управление браузером и прогоны веб-интерфейсов |
| [Agent Annotations](https://getbb.app/marketplace/agent-annotations) | Встроенный | Комментарии с контекстом элемента из вкладки Browser |
| [Docs](https://getbb.app/marketplace/simple-notes) | Официальный | Локальные папки Markdown, редактирование с агентом и принятие его правок |
| [Inline visualizations](https://getbb.app/marketplace/inline-vis) | Встроенный | HTML-визуализации и Markdown-файлы прямо в чате |
| [BB guide](https://getbb.app/marketplace/bb-guide) | Встроенный | Вводные инструкции BB и набор навыков для CLI и разработки плагинов |
| [Plugin Guide](https://getbb.app/marketplace/plugin-api-docs) | Встроенный | Интерактивная карта интерфейса и точных методов SDK |
| [Agent Traces](https://getbb.app/marketplace/agent-traces) | Сообщество | Разбор длительности хода по командам, инструментам, подагентам и ожиданию |
| [Handoff](https://getbb.app/marketplace/handoff) | Сообщество | Перенос или импорт сессии между агентами и машинами |
| [Agent Plugins](https://getbb.app/marketplace/agent-plugins) | Сообщество | Подключение навыков и одобренных MCP-инструментов из пакетов Agent Plugins |
| [Plugin Workshop](https://getbb.app/marketplace/plugin-workshop) | Сообщество | Управление этапами подготовки и разработки собственного плагина |

- **Инструкции.** При старте сессии BB добавляет содержимое `<dataDir>/AGENTS.md`, обычно `~/.bb/AGENTS.md`, а затем `.bb/AGENTS.md` из рабочей папки. Свои механизмы чтения инструкций используют и сами провайдеры. Плагин **Custom instructions** добавляет общие инструкции из настроек BB. [Конфигурация](https://github.com/get-bb/bb/blob/main/docs/configuration.md) · [Custom instructions](https://getbb.app/marketplace/custom-instructions)
- **Навыки.** Проектный навык можно хранить в `.bb/skills/<name>/SKILL.md`, пользовательский — в `<dataDir>/skills`. BB также показывает поддерживаемые навыки, которые находят сами агенты, а включённые плагины могут добавлять свои. Поиск внешних навыков идёт через `bb skill search [query]` по skills.sh. Названия и команды для конкретной установки показывает `bb guide agent-configuration`. [Конфигурация](https://github.com/get-bb/bb/blob/main/docs/configuration.md) · [BB guide](https://getbb.app/marketplace/bb-guide)

## Локальная справка CLI

Команды проверены по `bb --version`, `bb guide` и `--help` установленной версии 0.52.0. BB Server должен отвечать на запросы команд, которые читают состояния чатов, машин и установленных плагинов. [Официальный репозиторий BB](https://github.com/get-bb/bb) · [Справка по плагинам](https://github.com/get-bb/bb/blob/main/packages/templates/src/templates/bb-guide-plugins.md)

| Команды | Что дают |
| --- | --- |
| `bb guide`, `bb guide <chapter>`, `bb guide commands [group]` | Обзор, отдельные главы и индекс конкретных команд |
| `bb guide threads`, `bb guide environments`, `bb guide machines`, `bb guide providers` | Управление чатами, checkout и worktree, хостами и агентами |
| `bb guide browser`, `bb guide agent-configuration`, `bb guide plugins` | Браузер, инструкции, навыки и система плагинов |
| `bb status`, `bb provider list`, `bb machine list` | Текущая сессия, доступные провайдеры и машины |
| `bb plugin list`, `bb plugin search <query>`, `bb plugin source <id>`, `bb plugin logs <id>` | Установленные плагины, поиск по каталогу, фактический источник установки и журнал |
| `bb plugin rpc list [plugin-id]`, `bb plugin rpc inspect <plugin-id> [method]` | Список доступных RPC-методов и схемы вызова |
| `bb marketplace list`, `bb skill list`, `bb skill search [query]` | Каталоги плагинов, доступные навыки и поиск по реестру |

Форматы установки включают `bb plugin install <id>`, `bb plugin install git:<url>@<ref>`, `bb plugin install npm:<package>@<version>` и `bb plugin install path:<directory>`. `bb plugin enable <id>` включает уже установленный плагин. `bb marketplace add <source>` подключает каталог, который может содержать несколько расширений. [Справка по плагинам](https://github.com/get-bb/bb/blob/main/packages/templates/src/templates/bb-guide-plugins.md)

## Разработка плагина

- **Карта расширений.** Публичный Plugin Guide и такой же экран внутри BB показывают места для панелей, страниц, меню, композера, настроек и серверных функций. Карточка каждого места связывает его с типами и методами SDK и содержит **Copy for agent**. В установленном BB карточки открывает плагин `plugin-api-docs`. [Plugin Guide](https://getbb.app/plugin-guide) · [Plugin Guide в каталоге](https://getbb.app/marketplace/plugin-api-docs)
- **Пакет.** Плагин — TypeScript-пакет с метаданными, точками входа `bb` и диапазонами совместимости `engines` в `package.json`. Серверная часть может объявлять инструменты, CLI, RPC, HTTP, хранилище, настройки, службы и задачи. `app` добавляет интерфейс, а `host` выполняет работу на подключённой машине и может содержать мост провайдера. [Руководство для авторов](https://github.com/get-bb/bb/blob/main/plugins/bb-guide/skills/bb-plugin-authoring/SKILL.md) · [Документация SDK](https://github.com/get-bb/bb/blob/main/packages/plugin-sdk/README.md) · [API провайдеров](https://github.com/get-bb/bb/blob/main/docs/provider-plugin-api.md)
- **Цикл разработки.** `bb plugin new <name>` создаёт заготовку, `bb plugin types` сверяет версию SDK с работающим BB, `bb plugin build` собирает пакет в `dist/`. Локальный пакет ставится по пути, `bb plugin reload <id>` перезапускает его, а `bb plugin dev` пересобирает и перезагружает при правках. Для конкретных параметров служит `bb plugin <command> --help`. [Руководство для авторов](https://github.com/get-bb/bb/blob/main/plugins/bb-guide/skills/bb-plugin-authoring/SKILL.md)
- **Публикация.** Публичная карточка берётся из релиза и читает `package.json`, `bbMarketplace` и `PLUGIN_OVERVIEW.md`. Проверка `bb plugin publish --check` выдаёт ошибки оформления и дальнейшие шаги. Для GitHub требуется topic `bb-plugin` и semver-тег с `v`, для npm — ключевое слово `bb-plugin` и опубликованная версия. [Правила публикации](https://getbb.app/marketplace/publish)

## RentGPU Fast в этой схеме

- В чате нажмите `⌘⇧P` (`Ctrl+Shift+P` на других ОС) и найдите **RentGPU Fast · Открыть панель аренды**. Из терминала `bb tera-qwen-slot summary` читает сохранённый статус, а `bb tera-qwen-slot compare` запрашивает публичные каталоги и рассчитывает цены в рублях. [Инструкции RentGPU Fast](../README.md#первый-запуск)
- **BB** запускает выбранный харнесс и показывает чат, инструменты и панель. **RentGPU Fast** управляет арендой GPU, запуском движка, готовностью и SSH-туннелем. Связь между харнессом и моделью идёт через OpenAI-совместимый API на `127.0.0.1:18098`. [Архитектура и запуск RentGPU Fast](../README.md#разработка) · [Выбор харнесса](../README.md#выбор-харнесса)
- **Pi** получает модель из своего локального конфига. **OpenCode · RentGPU Fast** и **Microsoft Freehand · RentGPU Fast** подключаются в BB через ACP и используют модель текущей аренды. Каталог моделей OpenCode Console, включая Muse, принадлежит обычному профилю OpenCode. [Инструкции RentGPU Fast](../README.md#выбор-харнесса) · [Документация OpenCode ACP](https://opencode.ai/docs/cli/acp/) · [Каталог OpenCode Console](https://opencode.ai/docs/console/models/)
- На проверенном Mac работают `bb-guide` и `tera-qwen-slot`. Встроенные `plugin-api-docs` и `workflows` присутствуют, но выключены. Это состояние текущей установки по `bb plugin list --json`. Описание их назначения есть в каталоге. [Plugin Guide](https://getbb.app/marketplace/plugin-api-docs) · [Workflows](https://getbb.app/marketplace/workflows)
