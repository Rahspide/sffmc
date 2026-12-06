<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo-dark.svg" />
  <img src="docs/assets/logo.svg" alt="SFFMC" width="220" />
</picture>

# SFFMC

### Плагины OpenCode, портированные из Xiaomi MiMo-Code — drop in, без форка

[**🚀 Быстрый старт**](#-быстрый-старт) · [**📥 Установка**](./docs/install.md) · [**📦 Пакеты**](#-пять-пакетов) · [**📖 Документация**](./docs/getting-started.md) · [**💬 История изменений**](./CHANGELOG.ru.md) · [**🤝 Участие**](./CONTRIBUTING.md)

[![GitHub release](https://img.shields.io/github/v/release/Rahspide/sffmc?color=f59e0b&label=release&logo=github)](https://github.com/Rahspide/sffmc/releases/latest)
[![npm](https://img.shields.io/npm/v/@sffmc/runtime?color=f59e0b&label=%40sffmc&logo=npm)](https://www.npmjs.com/package/@sffmc/runtime)
[![OpenCode](https://img.shields.io/badge/OpenCode-2.4.x-58a6ff)](https://opencode.ai)
[![Bun](https://img.shields.io/badge/runtime-bun%201.4.0-f472b6?logo=bun&logoColor=f472b6)](https://bun.sh)
[![License: MIT](https://img.shields.io/badge/license-MIT-f59e0b)](./LICENSE)
[![Stars](https://img.shields.io/github/stars/Rahspide/sffmc?color=f59e0b&logo=github)](https://github.com/Rahspide/sffmc/stargazers)

[🇬🇧 English](./README.md) · [🇷🇺 Русский](./README.ru.md)

</div>

---

<details>
<summary>Содержание</summary>

- [TL;DR](#-tldr)
- [Зачем SFFMC?](#-зачем-sffmc)
- [Что внутри?](#-что-внутри)
- [Пять пакетов](#-пять-пакетов)
- [Быстрый старт](#-быстрый-старт)
- [CLI-справочник](#-cli-справочник)
- [Архитектура](#-архитектура)
- [Quality gates](#-quality-gates)
- [Документация](#-документация)
- [Contributing](#-contributing)

</details>

## ⚡ TL;DR

```bash
# 0. Нужен OpenCode 2.4.x, bun и jq
# 1. Клонируй репозиторий
git clone https://github.com/Rahspide/sffmc.git ~/.sffmc/plugins/sffmc
cd ~/.sffmc/plugins/sffmc && bun install --frozen-lockfile

# 2. Если конфига ещё нет, создай его и дай CLI дописать плагины
test -f ~/.config/opencode/opencode.json || { mkdir -p ~/.config/opencode && echo '{}' > ~/.config/opencode/opencode.json; }
./bin/sffmc init --yes

# 3. Перезапусти OpenCode
# 4. Проверь
./bin/sffmc doctor
```

`init` пишет ключ `plugins` с шестью **каталогами** плагинов: safety, memory, runtime и cognition трижды (это три плагина с тремя id). В сессии инструмент `sffmc_health` прогоняет 13 диагностик. Готово. Без форка, без патчей, без пересборки. Полный гайд: [docs/install.md](./docs/install.md).

---

## 🤔 Зачем SFFMC?

<table>
<tr>
<th width="50%">Голый OpenCode</th>
<th width="50%">OpenCode + SFFMC</th>
</tr>
<tr>
<td>Скрипты воркфлоу пишешь сам</td>
<td>⚙️ 7 встроенных воркфлоу (`deep-research`, `security-audit`, `refactor`, `plan`, `tdd`, `doc-gen`, `lib-migrate`)</td>
</tr>
<tr>
<td>Между сессиями всё забыто</td>
<td>💾 FTS5-память + dream-консолидация</td>
</tr>
<tr>
<td>Опасные вызовы проскакивают</td>
<td>🛡️ 5-слойный safety gate + auto-max эскалация</td>
</tr>
<tr>
<td>Один ответ на вопрос</td>
<td>🧠 Max-mode с LLM-as-judge — выбирает лучший из N кандидатов</td>
</tr>
<tr>
<td>Нет health-видимости</td>
<td>🔬 13 диагностик monorepo</td>
</tr>
</table>

**Название — небольшая шутка над upstream-проектом:** **S**ome **F**eature **f**rom **M**imo **C**ode.

---

## ✨ Что внутри?

<table>
<tr>
<td width="50%" valign="top">

### ⚙️ Workflow engine
JS-скрипты в песочнице с бюджетами, resume и дочерними воркфлоу. Пиши свои или копируй из 7 встроенных.

</td>
<td width="50%" valign="top">

### 🛡️ Safety gates
Ловит деструктивные операции до того, как они попадут на диск. Авто-восстановление после сбоя tools. Авто-эскалация в max-mode, если модель застряла.

</td>
</tr>
<tr>
<td width="50%" valign="top">

### 💾 Кросс-сессионная память
FTS5-поиск, checkpoint-журналирование, dream-консолидация. Контекст переживает между чатами — модель помнит вчерашние решения.

</td>
<td width="50%" valign="top">

### 🧠 Max-mode рассуждения
Генерирует N параллельных кандидатов, выбирает лучший через LLM-as-judge. Качество выше без оплаты за ретраи.

</td>
</tr>
</table>

[📖 Полный список фич →](./docs/mimo-code-features.md)

---

## 📦 Пять пакетов

| Пакет | Роль | Тип | Версия |
|---|---|---|---|
| [`@sffmc/runtime`](./packages/runtime) | Sandbox-оркестратор воркфлоу + 7 встроенных | Standalone plugin | ![npm](https://img.shields.io/npm/v/@sffmc/runtime?color=f59e0b) |
| [`@sffmc/cognition`](./packages/cognition) | Max-mode рассуждения, compose, health-диагностика | Standalone plugin | ![npm](https://img.shields.io/npm/v/@sffmc/cognition?color=f59e0b) |
| [`@sffmc/memory`](./packages/memory) | Кросс-сессионная память, judge, dream, checkpoint | **Composite** plugin | ![npm](https://img.shields.io/npm/v/@sffmc/memory?color=f59e0b) |
| [`@sffmc/safety`](./packages/safety) | Watchdog, safety gates, auto-max | **Composite** plugin | ![npm](https://img.shields.io/npm/v/@sffmc/safety?color=f59e0b) |
| [`@sffmc/utilities`](./packages/utilities) | Общий SDK — config, event-bus, hooks, paths | Library (без plugin slot) | ![npm](https://img.shields.io/npm/v/@sffmc/utilities?color=f59e0b) |

> **Composite** плагины могут читать состояние других SFFMC-плагинов, но писать только в свой слот. `utilities` потребляется остальными четырьмя и никогда не появляется в твоём массиве `plugins`.

---

## 🚀 Быстрый старт

Выбери способ установки, который тебе подходит:

### Вариант A — `sffmc init` (самый простой)

Склонируй репо и дай CLI прописать конфиг:

```bash
git clone https://github.com/Rahspide/sffmc.git ~/.sffmc/plugins/sffmc
cd ~/.sffmc/plugins/sffmc && bun install --frozen-lockfile
./bin/sffmc init --yes
```

`init` требует `jq` и существующий `~/.config/opencode/opencode.json`; если
OpenCode ещё не запускался, создай пустой файл (`echo '{}' > ...`).

OpenCode v2 читает ключ `plugins`, и каждая запись — **директория**, чей
`index.ts` экспортирует плагин по умолчанию. `init` дописывает шесть записей:
safety, memory, runtime и cognition трижды, потому что у cognition три
независимых plugin id:

```jsonc
{
  "plugins": [
    "/home/you/.sffmc/plugins/sffmc/packages/safety/src",
    "/home/you/.sffmc/plugins/sffmc/packages/memory/src",
    "/home/you/.sffmc/plugins/sffmc/packages/runtime/src",
    "/home/you/.sffmc/plugins/sffmc/packages/cognition/src/max-mode/src",
    "/home/you/.sffmc/plugins/sffmc/packages/cognition/src/compose/src",
    "/home/you/.sffmc/plugins/sffmc/packages/cognition/src/health/src"
  ]
}
```

Путь к файлу (`.../src/index.ts`) v2 молча пропускает, а установка npm-пакетов
по имени пока не работает: в опубликованных тарболах зависимость объявлена как
`workspace:*`. Подробности — в [docs/install.md](./docs/install.md).

Перезапусти OpenCode. Проверь установку:

```bash
./bin/sffmc doctor
```

В сессии инструмент `sffmc_health` прогоняет 13 диагностик. ✅

### Вариант B — one-liner (клонирует репо + авто-конфигурирует)

```bash
# macOS / Linux (нужен SSH-ключ на GitHub)
curl -fsSL https://raw.githubusercontent.com/Rahspide/sffmc/main/install.sh | bash

# Windows PowerShell
irm https://raw.githubusercontent.com/Rahspide/sffmc/main/install.ps1 | iex
```

Скрипт клонирует репо, ставит зависимости (`bun install`), запускает `sffmc init` и правит `opencode.json` за тебя. Ветку или тег можно переопределить через `SFFMC_VERSION` (теги до `v0.16.5` относятся к линии, совместимой с v1; `v0.17.0`: первый релиз v2).

### Вариант C — из исходников

```bash
git clone https://github.com/Rahspide/sffmc.git ~/.sffmc/plugins/sffmc
cd ~/.sffmc/plugins/sffmc
./install.sh          # bun install + sffmc init
```

> 📖 **Полный гайд** (пиннинг версий, troubleshooting, платформенные заметки):
> [docs/install.md →](./docs/install.md)

---

## 🔧 CLI-справочник

Каждая установка поставляет бинарь `sffmc`:

| Команда | Что делает |
|---|---|
| `sffmc init` | Ре-синк `opencode.json` со всеми четырьмя пакетами плагинов (шесть записей-директорий) |
| `sffmc init --all` | Тот же набор — все устанавливаемые пакеты плагинов (`utilities` — библиотека) |
| `sffmc init --yes` | Пропустить подтверждение |
| `sffmc update` | `git pull` + повторный `init` |
| `sffmc doctor` | Запустить 9-check диагностику |
| `sffmc uninstall` | Удалить все SFFMC-записи из `plugins` |

> 💡 Запускай `sffmc doctor` после любого апгрейда OpenCode — он ловит проблемы с порядком загрузки плагинов, пропавшие зависимости и config-drift.

---

## 🏗️ Архитектура

SFFMC следует **composite pattern**:
- **Каждый плагин свободно читает** состояние других плагинов.
- **Каждый плагин пишет только в свой слот** — никакого общего мутируемого состояния.
- **Hot-pluggable** — добавляй или убирай пакет, не трогая остальные.

![Architecture diagram](./docs/assets/architecture.svg)

**Регистрация хуков (OpenCode v2):** плагин регистрирует хуки внутри `Plugin.define({ id, setup(ctx) })`, на том домене, который владеет операцией — `ctx.session.hook("context", …)`, `ctx.tool.hook("execute.before", …)`, `ctx.event.subscribe()`, `ctx.tool.transform(…)`. Хост разводит регистрации по плагинам и снимает их при выгрузке, поэтому несколько плагинов могут висеть на одной операции без слияния, сортировки и перезаписи колбэков друг друга.

> 📖 **Полный SDK-референс**: [CONTRIBUTING.md →](./CONTRIBUTING.md)

---

## 🎬 Демо: safety gate ловит `rm -rf`

![Демо: safety gate перехватывает опасные команды](./docs/assets/demo-safety-rm-rf.gif)

*Реальная SFFMC-сессия — `@sffmc/safety` сразу **deny**-ит `rm -rf /` (строка `Error: [Rules] DENIED: ...` — дословный вывод из `packages/safety/src/rules/index.ts`). Для менее опасного `rm -rf /tmp/build` срабатывает **ask** — лог `WARN`, OpenCode показывает свой permission-диалог, юзер жмёт **Deny**.*

---

## 🧪 Quality gates

`bun run precommit` прогоняет те же проверки перед каждым коммитом: typecheck,
тесты по пакетам, load-order audit, public-content audit, ReDoS audit,
cleanroom и health summary. Что ловит каждый шаг, описано в
[CONTRIBUTING.md](./CONTRIBUTING.md).

> `bun.lock` регенерируется на каждый bump версии, чтобы пины в workspace синхронизировались с манифестами.

---

## 📚 Документация

| Док | Что внутри |
|---|---|
| [📥 Начало работы](./docs/getting-started.md) | Установка, первый воркфлоу, отладка |
| [⚙️ Dynamic workflow](./docs/dynamic-workflow.md) | Внутренности sandbox, бюджеты, модель ошибок |
| [🧪 Примеры воркфлоу](./docs/workflow-examples.md) | 5 копипастных воркфлоу |
| [📥 Гайд по установке](./docs/install.md) | Ручная установка, платформенные заметки |
| [🚀 Drone CI](./docs/drone-ci.md) | Референс CI-pipeline |
| [✨ Фичи MiMo](./docs/mimo-code-features.md) | Что портировано, что нет |

---

## 🤝 Contributing

1. **Fork** репо.
2. **Ветка** с говорящим именем: `feature/<slug>` или `fix/<slug>`.
3. **Код с тестами** — покрытие важно. Новая hook-категория? Добавь регрессионный тест и прогони `bun run audit:load-order`.
4. **Запусти** локальный gate: `bun run precommit`.
5. **Push** и **открой PR** — CI прогоняет те же 7 гейтов.

См. [CONTRIBUTING.md](./CONTRIBUTING.md) для референса plugin SDK, hook-категорий и архитектурных решений.

**Локальный dev-флоу** — клонируй репо, прогони `bun install`, затем направь записи `plugins` на директории плагинов своей рабочей копии:

```jsonc
{
  "plugins": [
    "/path/to/sffmc/packages/safety/src",
    "/path/to/sffmc/packages/memory/src",
    "/path/to/sffmc/packages/runtime/src",
    "/path/to/sffmc/packages/cognition/src/max-mode/src",
    "/path/to/sffmc/packages/cognition/src/compose/src",
    "/path/to/sffmc/packages/cognition/src/health/src"
  ]
}
```

Перезапусти OpenCode, чтобы подхватить правки, — переустанавливать не нужно.

---

## 📝 License

[MIT](./LICENSE) — см. файл для полного текста. Часть функциональности адаптирована из [Xiaomi MiMo-Code](https://github.com/XiaomiMiMo/MiMo-Code) под upstream-лицензией.

---

<sub align="center">Собрано с 🧡 от <a href="https://github.com/Rahspide">@Rahspide</a> · Powered by <a href="https://bun.sh">Bun</a> · Inspired by <a href="https://github.com/XiaomiMiMo/MiMo-Code">Xiaomi MiMo-Code</a></sub>
