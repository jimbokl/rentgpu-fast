# Передача Windows-агенту · RTX 3090 24 ГБ

**Задача** — на локальной RTX 3090 сравнить «Авто» и `xhigh` на том же наборе Qwen4 Q3, что и [RTX 4090](../README.md). Сохрани результаты в отдельный каталог. Не арендуй GPU и не меняй профиль BB. Работаем в WSL2, Ubuntu 24.04 x86-64. Готовый облачный бинарник SM89 не подходит для [RTX 3090 SM86](https://developer.nvidia.com/cuda/gpus).

## 1. Подготовка

В PowerShell проверь `nvidia-smi` и `wsl -l -v`. Если Ubuntu отсутствует, в PowerShell администратора выполни `wsl --install -d Ubuntu-24.04`, при необходимости перезагрузи компьютер. [Инструкция Microsoft](https://learn.microsoft.com/en-us/windows/wsl/install). Войди через `wsl -d Ubuntu-24.04`. Все дальнейшие команды выполняются в Bash внутри WSL2. Используй домашний каталог Linux, оставь место для 31,7 ГБ весов, CUDA и сборки. Желательно от 60 ГБ свободного места.

```bash
cd ~
nvidia-smi
sudo apt-get update
sudo apt-get install -y build-essential cmake ninja-build git python3 curl ca-certificates util-linux
git clone https://github.com/jimbokl/rentgpu-fast.git
cd ~/rentgpu-fast
git rev-parse HEAD
D=astra/sprint-3/windows-3090
bash "$D/wsl.sh" check
```

Если есть локальный репозиторий, используй актуальный `main` с сохранением чужих изменений. Проверка `check` запускается без GPU, не скачивает веса и сверяет входы и эталон. Если `/usr/local/cuda-12.8/bin/nvcc --version` уже работает, пропусти установку Toolkit. Драйвер ставится в Windows. [Правила CUDA для WSL](https://docs.nvidia.com/cuda/archive/12.8.1/wsl-user-guide/index.html).

```bash
curl -fsSL https://developer.download.nvidia.com/compute/cuda/repos/wsl-ubuntu/x86_64/cuda-keyring_1.1-1_all.deb -o /tmp/astra-cuda.deb
echo 'eea6cc5f0eaeb99082d054b8c05ae206a378e31e88048df0310d59f651dceed2  /tmp/astra-cuda.deb' | sha256sum -c - && sudo dpkg -i /tmp/astra-cuda.deb
sudo apt-get update
sudo apt-get install -y cuda-toolkit-12-8
```

## 2. Запуск

Из корня репозитория в WSL2 одна команда собирает Seppia под SM86, проверяет четыре теста, скачивает закреплённые веса с проверкой SHA-256 и выполняет полную серию.

```bash
bash astra/sprint-3/windows-3090/wsl.sh all
```

Для пошагового запуска вместо `all` используй следующий порядок.

```bash
D=astra/sprint-3/windows-3090
bash "$D/wsl.sh" build
bash "$D/wsl.sh" weights
bash "$D/wsl.sh" smoke
bash "$D/wsl.sh" full
```

- `smoke` выполняет шесть запросов на три задачи. `pair` запускает только финальную пару, 32 задачи на режим. `full` повторяет 354 замера и 10 прогревов, включая восемь режимов и длинный вход. Прогрев кэша в `pair` отличается от `full`.
- Скрипт слушает только `127.0.0.1:8098` и завершает свой процесс после замера. Для ручной диагностики используй `serve`, остановка через Ctrl+C. При нехватке RAM на сборке задай `JOBS=1`.
- При нехватке VRAM закрой другие GPU-программы. Запасной прогон — `ASTRA_CONTEXT=204800 bash "$D/wsl.sh" full`. Будет 350 замеров без длинного входа. Укажи другое окно при сравнении. Если WSL не видит GPU или модель не загружается, сохрани точную ошибку, не подменяй движок.

## 3. Дополнительно — Pi

Требуются Node.js 24 и npm внутри WSL. Установи Pi 1.10.0 в отдельную папку. Тестовый прокси применяет [патч](proxy-budget.patch) к временной копии исходников. BB не требуется. Для Pi используется окно 409 600.

```bash
D=astra/sprint-3/windows-3090
npm install --prefix "$HOME/.local/astra-pi" @earendil-works/pi-coding-agent@1.10.0
export PATH="$HOME/.local/astra-pi/node_modules/.bin:$PATH"
bash "$D/pi.sh" --check
bash "$D/wsl.sh" pi
```

## 4. Что вернуть

Каждый запуск печатает новый путь в `~/.cache/astra-3090/runs/`. Приложи `device.csv`, `context.txt`, `seppia-sm86.sha256`, `http/summary.json`, журналы HTTP и, если запускал, четыре журнала Pi. Укажи SHA коммита, версию драйвера, окно, число правильных ответов, ошибки по задачам, суммарное время, медиану и p90 общих успехов, попадания в кэш. В `summary.json` поле `paired` относится к новому запуску, `reference_4090_409600` — к эталону. Если `same_window_and_full_cache=false`, сравнивай скорость отдельно. Не публикуй веса или необработанный журнал сервера.

Эталон 4090 с полным кэшем — 28/32 за 16,33 с у `xhigh` и 27/32 за 18,73 с у «Авто». Свой результат на 3090 нужно измерить. До передачи проверены применение патчей, четыре CPU-теста движка, 60 тестов Pi и прохождение серий на имитаторе HTTP. CUDA-сборка и работа на Windows с 3090 ещё не проверены.

[Исходники Seppia](https://github.com/timoncool/seppia/tree/a24f3951b48bfc418233e78616c1cb8b9385c7e1) · [Лицензия движка и изменений](../../../patches/SEPPIA-LICENSE) · [Уведомления](../../../patches/SEPPIA-THIRD-PARTY-NOTICES.txt)
